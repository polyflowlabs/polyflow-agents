"""The device protocol (docs/charm.md §4).

JSON text frames for control, binary frames for bulk bytes. A binary frame's
first byte says which stream it belongs to, so audio up, a camera still up and
speech down can never be confused, whatever order they interleave in.

This module is the contract. `core/include/charm.h` in polyflowlabs/charm mirrors it on
the device side; change one, change both, and bump `VERSION`.
"""

from __future__ import annotations

import json
import re
from typing import Any, Dict, List, Optional, Tuple

VERSION = 2

# Binary stream tags: the first byte of every binary frame.
BIN_PTT_AUDIO = 0x01  # device → bridge: PCM s16le, 16 kHz, mono
BIN_SNAP_JPEG = 0x02  # device → bridge: one JPEG still, possibly split
BIN_SAY_AUDIO = 0x03  # bridge → device: TTS bytes in the `say.start` mime

PTT_SAMPLE_RATE = 16000
PTT_MAX_SECONDS = 60
PTT_MAX_BYTES = PTT_SAMPLE_RATE * 2 * PTT_MAX_SECONDS
SNAP_MAX_BYTES = 2 * 1024 * 1024
SAY_CHUNK_BYTES = 8 * 1024

# What a card may offer. Anything else from a model is dropped, not shown.
CARD_ACTIONS = ("approve", "deny", "done", "snooze", "more", "dismiss")
URGENCIES = ("now", "glance", "digest")
# A question card's buttons are answers, not actions: this is what fits on one.
ANSWER_MAX = 11

TURN_STATES = ("listening", "thinking", "speaking", "done", "error")


class ProtocolError(ValueError):
    """A frame the bridge will not act on. The message is safe to send back."""


def encode(frame_type: str, /, **fields: Any) -> str:
    """One text frame. `type` first so a device can switch on a prefix."""
    return json.dumps({"type": frame_type, **fields}, separators=(",", ":"), ensure_ascii=False)


def decode(text: str) -> Tuple[str, Dict[str, Any]]:
    try:
        frame = json.loads(text)
    except (TypeError, ValueError) as exc:
        raise ProtocolError("frame is not JSON") from exc

    if not isinstance(frame, dict) or not isinstance(frame.get("type"), str):
        raise ProtocolError("frame has no type")

    return frame["type"], frame


def split_binary(data: bytes) -> Tuple[int, bytes]:
    if not data:
        raise ProtocolError("empty binary frame")

    return data[0], data[1:]


def tag(stream: int, payload: bytes) -> bytes:
    return bytes((stream,)) + payload


def card_frame(card: Dict[str, Any]) -> str:
    """A card as the device sees it: no `why`, no internal refs."""
    return encode(
        "card",
        id=card["id"],
        # The device knows a question as `clarify`, whoever is asking.
        kind="clarify" if card.get("kind") == "question" else card.get("kind", "proposal"),
        urgency=card["tier"],
        title=card.get("title", ""),
        body=card.get("body", ""),
        actions=list(card.get("actions") or []),
        expires_at=card.get("expires_at"),
        source=card.get("source", ""),
    )


# The device's fonts are ASCII plus symbols; typography from a model would
# render as gaps. Mapped here so every frame the bridge sends is drawable.
_TYPOGRAPHY = str.maketrans(
    {"\u2018": "'", "\u2019": "'", "\u201c": '"', "\u201d": '"', "\u2013": "-", "\u2014": " - ", "\u2026": "...", "\u00a0": " "}
)


def clamp_text(value: Any, limit: int) -> str:
    text = " ".join(str(value or "").translate(_TYPOGRAPHY).split())

    return text if len(text) <= limit else text[: limit - 3].rstrip() + "..."


# Speech in parts: the first sentence alone, so it is heard soonest, then the
# rest in runs of whole sentences. A run is at most twice as long as the part
# before it, so it is synthesized (a few times faster than it plays) before
# that part has finished playing, and never more than this many characters.
SAY_PART_CHARS = 220
# The end of a sentence: its stop, any closing quote or bracket, then space.
_SENTENCE_END = re.compile(r"[.!?]+[\"')\]]*\s+")


def speech_parts(text: str, *, streamed: bool = False) -> List[str]:
    """`text` as the clips it is spoken in. Joined with spaces they are `text`.

    A streamed voice is heard while it is still being made, so nothing is
    gained by a short first part, and each new part costs a pause while the
    model starts again: it gets runs of whole sentences as long as allowed."""
    flat = " ".join(text.split())
    sentences, start = [], 0

    for match in _SENTENCE_END.finditer(flat):
        sentences.append(flat[start : match.end()].strip())
        start = match.end()

    if flat[start:].strip():
        sentences.append(flat[start:].strip())

    if len(sentences) <= 1:
        return sentences

    parts = [] if streamed else [sentences[0]]
    run = ""

    for sentence in sentences if streamed else sentences[1:]:
        if run and len(run) + 1 + len(sentence) > (SAY_PART_CHARS if streamed else min(SAY_PART_CHARS, 2 * len(parts[-1]))):
            parts.append(run)
            run = sentence
        else:
            run = f"{run} {sentence}".strip()

    if run:
        parts.append(run)

    return parts


def opt_str(frame: Dict[str, Any], key: str, limit: int = 128) -> Optional[str]:
    value = frame.get(key)

    if value is None:
        return None

    return str(value)[:limit]


def approval_title(description: object) -> str:
    """A card title for an approval: Hermes's reason for asking, as a question.

    Hermes describes a dangerous command in a few words ("delete files",
    "recursive delete"); that reads better on the wrist than "Approve?".
    """
    reason = " ".join(str(description or "").split()).rstrip(".?!")
    if not reason:
        return "Run this command?"
    return clamp_text(f"Allow {reason[0].lower()}{reason[1:]}?", 60)

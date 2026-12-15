"""The models a watch can choose between (docs/charm.md §4.3).

A watch talks in one Hermes session of its own, and that session can be moved
to another model the way a chat in the app can: `config.set` with `key:
"model"` and the session's id. The bridge offers a short list, keeps each
device's choice beside its token, and puts the choice back whenever the
session is opened again, since a session opened afresh starts on the
profile's model.

The list is `config.json`'s `"models"` when it has one (`[{"model": …,
"provider": …, "name": …}]`), and otherwise the models of the provider the
profile is on now. The watch lists at most eight (CHARM_MODELS in its core)
and shows about twenty characters of a name.
"""

from __future__ import annotations

import logging
import time
from typing import Any, Dict, List, Optional, Tuple

from . import store
from .hermes import HermesPort

logger = logging.getLogger(__name__)

MAX_MODELS = 8
NAME_CHARS = 23
ID_CHARS = 63
_PROVIDER = " --provider "


def model_id(model: str, provider: str) -> str:
    """What the watch holds for a model: the argument Hermes's `/model` takes."""
    return f"{model}{_PROVIDER}{provider}" if provider else model


def split_id(value: str) -> Tuple[str, str]:
    model, _, provider = value.partition(_PROVIDER)

    return model.strip(), provider.strip()


def short_name(model: str) -> str:
    """`openrouter/qwen/qwen3.8-27b` is `qwen3.8-27b` on a wrist."""
    return (model.rstrip("/").rsplit("/", 1)[-1] or model)[:NAME_CHARS]


class Models:
    """What the host offers, and which model each device chose."""

    def __init__(self, hermes: HermesPort, listed: Optional[List[Dict[str, Any]]] = None, *, probe_every: float = 60.0) -> None:
        self.hermes = hermes
        self._listed = listed or []
        self._probe_every = probe_every
        self._probed_at = 0.0
        self._offered: List[Dict[str, str]] = []
        self._own = ""

    async def offered(self) -> List[Dict[str, str]]:
        """`[{"id", "name"}]`. Empty when the host has nothing to choose between."""
        now = time.monotonic()

        if not self._probed_at or now - self._probed_at > self._probe_every:
            self._probed_at = now
            try:
                found, own = await self.hermes.models()
            except Exception:
                logger.warning("[charm] could not list the host's models", exc_info=True)
                found, own = [], {}

            rows = self._listed or found
            offered = []

            for row in rows:
                model, provider = str(row.get("model") or ""), str(row.get("provider") or "")
                ident = model_id(model, provider)
                if model and len(ident) <= ID_CHARS:
                    offered.append({"id": ident, "name": str(row.get("name") or short_name(model))[:NAME_CHARS]})

            # Nothing to list when the host could not be asked: a pick would fail.
            self._offered = offered[:MAX_MODELS] if found or own else []
            self._own = model_id(str(own.get("model") or ""), str(own.get("provider") or "")) if own.get("model") else ""

        return list(self._offered)

    def own(self) -> str:
        """The id of the model the host uses when a device has not chosen."""
        return self._own

    def chosen(self, device_id: str) -> str:
        device = (store.load_config().get("devices") or {}).get(device_id) or {}

        return str(device.get("model") or "")

    def choose(self, device_id: str, model: str) -> None:
        """Remember it beside the device's token. "" goes back to the host's own."""
        with store.locked("config"):
            config = store.load_config()
            device = config.setdefault("devices", {}).setdefault(device_id, {})
            if model:
                device["model"] = model
            else:
                device.pop("model", None)
            store.save_config(config)

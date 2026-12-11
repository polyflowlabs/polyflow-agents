cmake_minimum_required(VERSION 3.16)
project(charm_sim C)

set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)

include(FetchContent)

find_package(SDL2 REQUIRED)

# ── LVGL ──────────────────────────────────────────────────────────────────────
set(LV_CONF_PATH "${CMAKE_CURRENT_SOURCE_DIR}/lv_conf.h" CACHE STRING "" FORCE)
set(LV_CONF_BUILD_DISABLE_EXAMPLES ON CACHE BOOL "" FORCE)
set(LV_CONF_BUILD_DISABLE_DEMOS ON CACHE BOOL "" FORCE)
set(LV_CONF_BUILD_DISABLE_THORVG_INTERNAL ON CACHE BOOL "" FORCE)
FetchContent_Declare(lvgl
    GIT_REPOSITORY https://github.com/lvgl/lvgl.git
    GIT_TAG v9.2.2
    GIT_SHALLOW TRUE)

# ── cJSON (ESP-IDF ships the same library as its `json` component) ────────────
set(ENABLE_CJSON_TEST OFF CACHE BOOL "" FORCE)
set(ENABLE_CJSON_UTILS OFF CACHE BOOL "" FORCE)
set(BUILD_SHARED_AND_STATIC_LIBS OFF CACHE BOOL "" FORCE)
set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(CJSON_BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(ENABLE_TARGET_EXPORT OFF CACHE BOOL "" FORCE)
FetchContent_Declare(cjson
    GIT_REPOSITORY https://github.com/DaveGamble/cJSON.git
    GIT_TAG v1.7.18
    GIT_SHALLOW TRUE)

# ── minimp3: speech often arrives as MP3 (header-only) ───────────────────────
FetchContent_Declare(minimp3
    GIT_REPOSITORY https://github.com/lieff/minimp3.git
    GIT_TAG master
    GIT_SHALLOW TRUE)

# cJSON 1.7.18 still asks for CMake 2.8, which CMake 4 refuses to configure.
# Its build works unchanged under newer policies.
set(CMAKE_POLICY_VERSION_MINIMUM 3.5)
FetchContent_MakeAvailable(lvgl cjson)
FetchContent_GetProperties(minimp3)
if(NOT minimp3_POPULATED)
    FetchContent_Populate(minimp3)
endif()

target_include_directories(lvgl PUBLIC ${SDL2_INCLUDE_DIRS} "${CMAKE_CURRENT_SOURCE_DIR}")
target_include_directories(cjson PUBLIC "${cjson_SOURCE_DIR}")

add_subdirectory(../core charm_core)

add_executable(charm-sim
    main.c
    ws.c
    audio.c
)
target_include_directories(charm-sim PRIVATE "${minimp3_SOURCE_DIR}")
target_link_libraries(charm-sim PRIVATE charm_core lvgl cjson ${SDL2_LIBRARIES} m)
if(CMAKE_C_COMPILER_ID MATCHES "GNU|Clang")
    target_compile_options(charm-sim PRIVATE -Wall -Wextra -Wno-unused-parameter)
endif()

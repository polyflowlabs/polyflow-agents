# The portable core. Built as a plain CMake library by the simulator; the
# ESP-IDF board target wraps the same sources as a component.
#
# Expects the consumer to provide `lvgl` and `cjson` targets.

add_library(charm_core STATIC
    src/charm_app.c
    src/charm_ui.c
)

target_include_directories(charm_core
    PUBLIC include
    PRIVATE src
)

target_link_libraries(charm_core PUBLIC lvgl cjson)

if(CMAKE_C_COMPILER_ID MATCHES "GNU|Clang")
    target_compile_options(charm_core PRIVATE -Wall -Wextra -Wno-unused-parameter)
endif()

add_library(elysia_audio_core STATIC
  src/audio_backend_factory.cpp
  src/audio_decoder.cpp
  src/audio_engine.cpp
  src/audio_rpc_handler.cpp
  src/bus_state.cpp
  src/cli_options.cpp
  src/null_audio_backend.cpp
)

if(WIN32)
  target_sources(elysia_audio_core PRIVATE src/winmm_audio_backend.cpp)
  target_link_libraries(elysia_audio_core PUBLIC winmm)
endif()

if(ELYSIA_USE_MINIAUDIO)
  find_path(ELYSIA_MINIAUDIO_INCLUDE_DIR miniaudio.h
    PATHS
      "${CMAKE_CURRENT_SOURCE_DIR}/third_party"
      "${CMAKE_SOURCE_DIR}/third_party"
      ENV MINIAUDIO_INCLUDE_DIR
  )
  if(NOT ELYSIA_MINIAUDIO_INCLUDE_DIR)
    message(FATAL_ERROR "ELYSIA_USE_MINIAUDIO=ON but miniaudio.h was not found locally.")
  endif()
  target_include_directories(elysia_audio_core PRIVATE "${ELYSIA_MINIAUDIO_INCLUDE_DIR}")
  target_compile_definitions(elysia_audio_core PUBLIC ELYSIA_HAS_MINIAUDIO=1)
endif()

target_include_directories(elysia_audio_core
  PUBLIC
    "${CMAKE_CURRENT_SOURCE_DIR}/include"
)

target_link_libraries(elysia_audio_core PUBLIC elysia_common)
elysia_configure_target(elysia_audio_core)

add_executable(elysia-audio-executor
  src/main.cpp
)

target_link_libraries(elysia-audio-executor PRIVATE elysia_audio_core)
elysia_configure_target(elysia-audio-executor)

if(ELYSIA_BUILD_NATIVE_TESTS)
  add_executable(elysia-audio-unit-tests
    tests/unit_tests.cpp
  )
  target_link_libraries(elysia-audio-unit-tests PRIVATE elysia_audio_core)
  elysia_configure_target(elysia-audio-unit-tests)
  add_test(NAME elysia_audio_unit_tests COMMAND elysia-audio-unit-tests)
endif()

cmake_minimum_required(VERSION 3.20)

project(elysia_native VERSION 0.1.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

option(ELYSIA_BUILD_AUDIO "Build elysia-audio-executor dual-bus native audio daemon" ON)
option(ELYSIA_BUILD_LIVE2D "Build elysia-live2d-executor (stub/headless by default; optional CUBISM_SDK_PATH)" ON)
option(ELYSIA_USE_MINIAUDIO "Enable miniaudio backend when miniaudio.h is available locally" OFF)
option(ELYSIA_BUILD_NATIVE_TESTS "Build native C++ unit tests" ON)

if(ELYSIA_BUILD_NATIVE_TESTS)
  include(CTest)
  enable_testing()
endif()

set(CUBISM_SDK_PATH "" CACHE PATH "Optional path to local Live2D Cubism Native SDK (never committed to repo)")

function(elysia_configure_target target_name)
  target_compile_features(${target_name} PUBLIC cxx_std_20)
  if(MSVC)
    target_compile_options(${target_name} PRIVATE /W4 /permissive- /utf-8 /EHsc)
  else()
    target_compile_options(${target_name} PRIVATE -Wall -Wextra -Wpedantic -Wshadow)
  endif()
  if(WIN32)
    target_compile_definitions(${target_name} PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN _CRT_SECURE_NO_WARNINGS)
  endif()
endfunction()

add_subdirectory(common)

if(ELYSIA_BUILD_AUDIO)
  add_subdirectory(audio-executor)
endif()

if(ELYSIA_BUILD_LIVE2D)
  add_subdirectory(live2d-executor)
endif()

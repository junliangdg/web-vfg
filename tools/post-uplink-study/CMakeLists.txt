cmake_minimum_required(VERSION 3.24)
project(webvfg_post_uplink LANGUAGES CXX)

set(BOOST_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/../../build/sdk-cache/boost_1_89_0" CACHE PATH "Boost headers")
add_executable(webvfg-post-uplink receive.cpp)
target_compile_features(webvfg-post-uplink PRIVATE cxx_std_20)
target_compile_definitions(webvfg-post-uplink PRIVATE _WIN32_WINNT=0x0A00 NOMINMAX WIN32_LEAN_AND_MEAN BOOST_ALL_NO_LIB)
target_include_directories(webvfg-post-uplink SYSTEM PRIVATE "${BOOST_ROOT}")
target_link_libraries(webvfg-post-uplink PRIVATE ws2_32 mswsock)

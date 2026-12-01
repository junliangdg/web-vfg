get_filename_component(boost_cache "${CMAKE_CURRENT_LIST_DIR}/../build/sdk-cache" ABSOLUTE)
set(boost_version "1.89.0")
string(REPLACE "." "_" boost_version_underscores "${boost_version}")
set(boost_directory "boost_${boost_version_underscores}")
set(boost_archive "${boost_cache}/${boost_directory}.tar.bz2")

function(webvfg_fetch_boost_archive)
    set(boost_hash 85a33fa22621b4f314f8e85e1a5e2a9363d22e4f4992925d4bb3bc631b5a0c7a)
    if(EXISTS "${boost_archive}")
        file(SHA256 "${boost_archive}" actual_boost_hash)
        if(actual_boost_hash STREQUAL boost_hash)
            return()
        endif()
    endif()

    file(MAKE_DIRECTORY "${boost_cache}")
    file(DOWNLOAD "https://archives.boost.io/release/${boost_version}/source/${boost_directory}.tar.bz2"
        "${boost_archive}.part" TLS_VERIFY ON EXPECTED_HASH "SHA256=${boost_hash}")
    file(RENAME "${boost_archive}.part" "${boost_archive}")
endfunction()

if(CMAKE_SCRIPT_MODE_FILE STREQUAL CMAKE_CURRENT_LIST_FILE)
    webvfg_fetch_boost_archive()
endif()

# Dependencies come from vcpkg when it is available (Windows / Visual Studio preset).
# Otherwise (Linux, macOS, Termux) sqlite3 and libsodium are taken from the system via
# pkg-config, and cpp-httplib + nlohmann/json are downloaded by CMake (header-only).
find_package(httplib CONFIG QUIET)
find_package(nlohmann_json CONFIG QUIET)
find_package(unofficial-sqlite3 CONFIG QUIET)
find_package(unofficial-sodium CONFIG QUIET)

if(httplib_FOUND AND nlohmann_json_FOUND AND unofficial-sqlite3_FOUND AND unofficial-sodium_FOUND)
    set(CSU_LIBS
        httplib::httplib
        unofficial::sqlite3::sqlite3
        unofficial-sodium::sodium
        nlohmann_json::nlohmann_json)
else()
    message(STATUS "vcpkg packages not found; using system sqlite3/libsodium and downloading header-only libs")
    include(FetchContent)
    find_package(PkgConfig REQUIRED)
    pkg_check_modules(SQLITE3 REQUIRED IMPORTED_TARGET sqlite3)
    pkg_check_modules(SODIUM REQUIRED IMPORTED_TARGET libsodium)

    # Only download what is not already provided by the system.
    if(NOT TARGET httplib::httplib)
        FetchContent_Declare(httplib
            GIT_REPOSITORY https://github.com/yhirose/cpp-httplib.git
            GIT_TAG        v0.18.3)
        FetchContent_MakeAvailable(httplib)
    endif()
    if(NOT TARGET nlohmann_json::nlohmann_json)
        FetchContent_Declare(json
            URL https://github.com/nlohmann/json/releases/download/v3.11.3/json.tar.xz)
        FetchContent_MakeAvailable(json)
    endif()

    set(CSU_LIBS
        httplib::httplib
        PkgConfig::SQLITE3
        PkgConfig::SODIUM
        nlohmann_json::nlohmann_json)
endif()

# OpenSSL lets the server talk to Google (https) for Google sign-in.
find_package(OpenSSL QUIET)
if(OpenSSL_FOUND)
    list(APPEND CSU_LIBS OpenSSL::SSL OpenSSL::Crypto)
else()
    message(WARNING "OpenSSL not found: Google sign-in will be disabled (username/password still works).")
endif()

add_executable(CSU_Minimap_Server
    src/main.cpp
)

target_link_libraries(CSU_Minimap_Server PRIVATE ${CSU_LIBS})

target_compile_definitions(CSU_Minimap_Server
    PRIVATE
        CSU_FRONTEND_PATH="${CMAKE_CURRENT_SOURCE_DIR}/../frontend"
        CSU_MAP_DATA_PATH="${CMAKE_CURRENT_SOURCE_DIR}/../frontend/map.json"
        CSU_DB_PATH="${CMAKE_CURRENT_SOURCE_DIR}/data/csunimap.db"
)

if(OpenSSL_FOUND)
    target_compile_definitions(CSU_Minimap_Server PRIVATE CPPHTTPLIB_OPENSSL_SUPPORT)
endif()

# Developer tool: fake users for testing the social features (see tools/csu_seed.cpp).
add_executable(csu_seed ../tools/csu_seed.cpp)
target_link_libraries(csu_seed PRIVATE ${CSU_LIBS})
target_compile_definitions(csu_seed PRIVATE
    CSU_DB_PATH="${CMAKE_CURRENT_SOURCE_DIR}/data/csunimap.db")

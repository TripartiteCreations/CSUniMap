find_package(httplib CONFIG REQUIRED)
find_package(unofficial-sqlite3 CONFIG REQUIRED)
find_package(unofficial-sodium CONFIG REQUIRED)
find_package(nlohmann_json CONFIG REQUIRED)

add_executable(CSU_Minimap_Server
    src/main.cpp
)

target_link_libraries(CSU_Minimap_Server
    PRIVATE
        httplib::httplib
        unofficial::sqlite3::sqlite3
        unofficial-sodium::sodium
        nlohmann_json::nlohmann_json
)

target_compile_definitions(CSU_Minimap_Server
    PRIVATE
        CSU_FRONTEND_PATH="${CMAKE_CURRENT_SOURCE_DIR}/../frontend"
        CSU_MAP_DATA_PATH="${CMAKE_CURRENT_SOURCE_DIR}/../frontend/data/export.json"
        CSU_DB_PATH="${CMAKE_CURRENT_SOURCE_DIR}/data/csunimap.db"
)

get_target_property(HTTPLIB_INCLUDE_DIRS httplib::httplib INTERFACE_INCLUDE_DIRECTORIES)

message(STATUS "HTTPLIB INCLUDE DIRS: ${HTTPLIB_INCLUDE_DIRS}")

#include <atomic>
#include <chrono>
#include <fstream>
#include <iostream>
#include <sstream>
#include <thread>

#include <httplib.h>

#include "../api.hpp"
#include "../permanent_db.hpp"
#include "../temp_store.hpp"

// These are normally set by backend/CMakeLists.txt; the fallbacks keep the file compiling on its own.
#ifndef CSU_FRONTEND_PATH
#define CSU_FRONTEND_PATH "../frontend"
#endif
#ifndef CSU_MAP_DATA_PATH
#define CSU_MAP_DATA_PATH "../frontend/data/export.json"
#endif
#ifndef CSU_DB_PATH
#define CSU_DB_PATH "data/csunimap.db"
#endif

int main()
{
    httplib::Server server;

    if (!server.set_mount_point("/", CSU_FRONTEND_PATH))
    {
        std::cerr << "ERROR: Could not mount frontend directory.\n";
        std::cerr << "Path: " << CSU_FRONTEND_PATH << "\n";
        return 1;
    }

    // Permanent (SQLite) + temporary (in-memory) data, and all /api routes for them
    try
    {
        static PermanentDb db(CSU_DB_PATH);
        static TempStore temp;
        registerApi(server, db, temp);

        static std::atomic<bool> running{ true };
        std::thread([&]
        {
            while (running)
            {
                std::this_thread::sleep_for(std::chrono::seconds(30));
                temp.sweep();
            }
        }).detach();
    }
    catch (const std::exception& e)
    {
        std::cerr << "ERROR: Could not start database: " << e.what() << "\n";
        return 1;
    }

    // Existing API

    server.Get("/api/test",
        [](const httplib::Request&, httplib::Response& res)
        {
            res.set_content(
                R"({
                "success": true,
                "message": "C++ backend is working!",
                "server": "CSUniMap",
                "version": "0.2.0"
            })",
                "application/json"
            );
        });

    server.Get("/api/map",
        [](const httplib::Request&, httplib::Response& res)
        {
            std::ifstream file(CSU_MAP_DATA_PATH);

            if (!file.is_open())
            {
                res.status = 500;
                res.set_content(
                    R"({
                    "success": false,
                    "error": "Could not open export.json"
                })",
                    "application/json"
                );
                return;
            }

            std::stringstream buffer;
            buffer << file.rdbuf();
            res.set_content(buffer.str(), "application/json");
        });

    std::cout << "CSUniMap Server\n";
    std::cout << "Website : http://localhost:8080/\n";
    std::cout << "Test    : http://localhost:8080/api/test\n";
    std::cout << "Map     : http://localhost:8080/api/map\n";

    if (!server.listen("0.0.0.0", 8080))
    {
        std::cerr << "Failed to start server on port 8080.\n";
        return 1;
    }

    return 0;
}

#include <atomic>
#include <cstdlib>
#include <chrono>
#include <fstream>
#include <iostream>
#include <sstream>
#include <thread>

#include <httplib.h>

#include "../api.hpp"
#include "../api_extra.hpp"
#include "../chat_store.hpp"
#include "../pathfinder.hpp"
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

    // Never cache: replaces the old Python dev server, whose only job was sending this header.
    server.set_post_routing_handler(
        [](const httplib::Request&, httplib::Response& res)
        {
            res.set_header("Cache-Control", "no-store");
        });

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
        static ChatStore chat;
        static PathFinder paths;
        if (paths.load(CSU_MAP_DATA_PATH))
            std::cout << "Pathfinding: loaded " << paths.nodeCount() << " path nodes\n";
        else
            std::cout << "Pathfinding: no path data in " << CSU_MAP_DATA_PATH
                      << " (routes will be straight lines)\n";

        registerApi(server, db, temp);
        const char* googleId = std::getenv("CSU_GOOGLE_CLIENT_ID");
        registerExtraApi(server, db, temp, chat, paths, googleId ? googleId : "");
        std::cout << (googleId && *googleId ? "Google sign-in: enabled\n"
                                            : "Google sign-in: off (set CSU_GOOGLE_CLIENT_ID to enable)\n");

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
                    "error": "Could not open map data"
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
    std::cout << "Route   : http://localhost:8080/api/route?from_lat=8.9560&from_lng=125.5975&to_lat=8.9540&to_lng=125.5972\n";

    if (!server.listen("0.0.0.0", 8080))
    {
        std::cerr << "Failed to start server on port 8080.\n";
        return 1;
    }

    return 0;
}

#pragma once
// All /api/* routes for accounts, friends, live location and pings.
// Call registerApi(server, db, temp) once from main().

#include <httplib.h>
#include <nlohmann/json.hpp>

#include <chrono>
#include <optional>
#include <string>

#include "permanent_db.hpp"
#include "temp_store.hpp"

namespace api_detail
{
    using json = nlohmann::json;

    inline void reply(httplib::Response& res, int status, const json& body)
    {
        res.status = status;
        res.set_content(body.dump(), "application/json");
    }

    inline json fail(const std::string& message)
    {
        return json{ { "success", false }, { "error", message } };
    }

    inline json parseBody(const httplib::Request& req)
    {
        json j = json::parse(req.body, nullptr, false);
        return j.is_object() ? j : json::object();
    }

    inline std::string getString(const json& j, const char* key)
    {
        if (j.contains(key) && j[key].is_string()) return j[key].get<std::string>();
        return "";
    }

    inline bool getNumber(const json& j, const char* key, double& out)
    {
        if (j.contains(key) && j[key].is_number())
        {
            out = j[key].get<double>();
            return true;
        }
        return false;
    }

    inline bool validUsername(const std::string& u)
    {
        if (u.size() < 3 || u.size() > 20) return false;
        for (unsigned char c : u)
            if (!(std::isalnum(c) || c == '_')) return false;
        return true;
    }

    inline std::optional<TempStore::Session> authenticate(const httplib::Request& req,
                                                          TempStore& temp)
    {
        const std::string prefix = "Bearer ";
        std::string h = req.get_header_value("Authorization");
        if (h.rfind(prefix, 0) != 0) return std::nullopt;
        return temp.getSession(h.substr(prefix.size()));
    }

    // Wraps a handler so it only runs for logged-in users.
    template <class F>
    httplib::Server::Handler authed(TempStore* temp, F handler)
    {
        return [temp, handler](const httplib::Request& req, httplib::Response& res)
        {
            auto s = authenticate(req, *temp);
            if (!s)
            {
                reply(res, 401, fail("Not logged in."));
                return;
            }
            handler(req, res, *s);
        };
    }
}

inline void registerApi(httplib::Server& server, PermanentDb& db, TempStore& temp)
{
    using namespace api_detail;
    using httplib::Request;
    using httplib::Response;
    using Session = TempStore::Session;

    PermanentDb* D = &db;
    TempStore*   T = &temp;

    server.set_payload_max_length(16 * 1024);

    server.set_exception_handler(
        [](const Request&, Response& res, std::exception_ptr)
        {
            reply(res, 500, fail("Internal server error."));
        });

    // ---------------- accounts ----------------

    server.Post("/api/register", [D, T](const Request& req, Response& res)
    {
        json b = parseBody(req);
        std::string username = getString(b, "username");
        std::string password = getString(b, "password");

        if (!validUsername(username))
            return reply(res, 400, fail("Username must be 3-20 characters: letters, numbers, underscore."));
        if (password.size() < 8 || password.size() > 128)
            return reply(res, 400, fail("Password must be 8-128 characters."));

        auto user = D->createUser(username, password);
        if (!user)
            return reply(res, 409, fail("That username is already taken."));

        std::string token = T->createSession(user->id, user->username);
        reply(res, 201, json{
            { "success", true },
            { "token", token },
            { "user", { { "id", user->id }, { "username", user->username } } } });
    });

    server.Post("/api/login", [D, T](const Request& req, Response& res)
    {
        json b = parseBody(req);
        auto user = D->verifyLogin(getString(b, "username"), getString(b, "password"));
        if (!user)
            return reply(res, 401, fail("Wrong username or password."));

        std::string token = T->createSession(user->id, user->username);
        reply(res, 200, json{
            { "success", true },
            { "token", token },
            { "user", { { "id", user->id }, { "username", user->username } } } });
    });

    server.Post("/api/logout", authed(T, [T](const Request&, Response& res, const Session& s)
    {
        T->clearPosition(s.userId);
        T->destroySession(s.token);
        reply(res, 200, json{ { "success", true } });
    }));

    server.Get("/api/me", authed(T, [](const Request&, Response& res, const Session& s)
    {
        reply(res, 200, json{
            { "success", true },
            { "user", { { "id", s.userId }, { "username", s.username } } } });
    }));

    // ---------------- friends (permanent) ----------------

    server.Get("/api/friends", authed(T, [D](const Request&, Response& res, const Session& s)
    {
        json list = json::array();
        for (const auto& f : D->listFriends(s.userId))
            list.push_back({ { "username", f.username }, { "relation", f.relation } });
        reply(res, 200, json{ { "success", true }, { "friends", list } });
    }));

    server.Post("/api/friends/request", authed(T, [D](const Request& req, Response& res, const Session& s)
    {
        std::string name = getString(parseBody(req), "username");
        std::string r = D->requestFriend(s.userId, name);

        if (r == "not_found")         return reply(res, 404, fail("No user with that name."));
        if (r == "self")              return reply(res, 400, fail("You cannot add yourself."));
        if (r == "already_friends")   return reply(res, 409, fail("You are already friends."));
        if (r == "already_requested") return reply(res, 409, fail("Request already sent."));
        reply(res, 200, json{ { "success", true }, { "result", r } });
    }));

    server.Post("/api/friends/accept", authed(T, [D](const Request& req, Response& res, const Session& s)
    {
        bool ok = D->acceptFriend(s.userId, getString(parseBody(req), "username"));
        if (!ok) return reply(res, 404, fail("No pending request from that user."));
        reply(res, 200, json{ { "success", true } });
    }));

    // Unfriend / decline / cancel
    server.Post("/api/friends/remove", authed(T, [D](const Request& req, Response& res, const Session& s)
    {
        bool ok = D->removeFriend(s.userId, getString(parseBody(req), "username"));
        if (!ok) return reply(res, 404, fail("Nothing to remove."));
        reply(res, 200, json{ { "success", true } });
    }));

    // ---------------- live location (temporary) ----------------

    server.Post("/api/location", authed(T, [T](const Request& req, Response& res, const Session& s)
    {
        json b = parseBody(req);
        double lat, lng;
        if (!getNumber(b, "lat", lat) || !getNumber(b, "lng", lng) ||
            lat < -90 || lat > 90 || lng < -180 || lng > 180)
            return reply(res, 400, fail("lat and lng are required numbers."));

        T->setPosition(s.userId, lat, lng);
        reply(res, 200, json{ { "success", true } });
    }));

    // Stop sharing
    server.Delete("/api/location", authed(T, [T](const Request&, Response& res, const Session& s)
    {
        T->clearPosition(s.userId);
        reply(res, 200, json{ { "success", true } });
    }));

    // Online friends who are currently sharing
    server.Get("/api/friends/locations", authed(T, [D, T](const Request&, Response& res, const Session& s)
    {
        json list = json::array();
        auto now = TempStore::Clock::now();

        for (const auto& f : D->listFriends(s.userId))
        {
            if (f.relation != "friend") continue;
            auto pos = T->getFreshPosition(f.id);
            if (!pos) continue;

            auto age = std::chrono::duration_cast<std::chrono::seconds>(now - pos->updated).count();
            list.push_back({ { "username", f.username },
                             { "lat", pos->lat },
                             { "lng", pos->lng },
                             { "age_seconds", age } });
        }
        reply(res, 200, json{ { "success", true }, { "locations", list } });
    }));

    // ---------------- pings / meet-up points (temporary) ----------------

    server.Post("/api/pings", authed(T, [D, T](const Request& req, Response& res, const Session& s)
    {
        json b = parseBody(req);
        double lat, lng;
        if (!getNumber(b, "lat", lat) || !getNumber(b, "lng", lng) ||
            lat < -90 || lat > 90 || lng < -180 || lng > 180)
            return reply(res, 400, fail("lat and lng are required numbers."));

        auto target = D->findUser(getString(b, "username"));
        if (!target || !D->isFriend(s.userId, target->id))
            return reply(res, 404, fail("You can only ping your friends."));

        std::string label = getString(b, "label");
        if (label.size() > 60) label.resize(60);
        if (label.empty()) label = "Meet here";

        T->addPing(s.userId, s.username, target->id, lat, lng, label);
        reply(res, 200, json{ { "success", true } });
    }));

    server.Get("/api/pings", authed(T, [T](const Request&, Response& res, const Session& s)
    {
        json list = json::array();
        auto now = TempStore::Clock::now();

        for (const auto& p : T->pingsFor(s.userId))
        {
            auto left = std::chrono::duration_cast<std::chrono::seconds>(p.expires - now).count();
            list.push_back({ { "id", p.id },
                             { "from", p.fromName },
                             { "lat", p.lat },
                             { "lng", p.lng },
                             { "label", p.label },
                             { "expires_in_seconds", left } });
        }
        reply(res, 200, json{ { "success", true }, { "pings", list } });
    }));

    server.Post("/api/pings/dismiss", authed(T, [T](const Request& req, Response& res, const Session& s)
    {
        double id;
        if (!getNumber(parseBody(req), "id", id) || id < 0)
            return reply(res, 400, fail("id is required."));

        T->dismissPing(s.userId, static_cast<std::uint64_t>(id));
        reply(res, 200, json{ { "success", true } });
    }));
}

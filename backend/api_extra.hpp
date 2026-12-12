#pragma once
// /api routes for walking routes and chat (global room + friend DMs).
// Call registerExtraApi(...) once from main(), after registerApi(...).

#include "api.hpp"
#include "chat_store.hpp"
#include "google_auth.hpp"
#include "pathfinder.hpp"

#include <cstdlib>

namespace api_detail
{
    // Reads a numeric query parameter such as ?from_lat=8.95 ; false if missing or not a number.
    inline bool queryNumber(const httplib::Request& req, const char* key, double& out)
    {
        if (!req.has_param(key)) return false;
        const std::string v = req.get_param_value(key);
        char* end = nullptr;
        out = std::strtod(v.c_str(), &end);
        return end != v.c_str() && *end == '\0' && std::isfinite(out);
    }

    inline bool validLatLng(double lat, double lng)
    {
        return lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
    }

    inline std::uint64_t queryId(const httplib::Request& req, const char* key)
    {
        double v = 0;
        return (queryNumber(req, key, v) && v > 0) ? static_cast<std::uint64_t>(v) : 0;
    }
}

inline void registerExtraApi(httplib::Server& server, PermanentDb& db, TempStore& temp,
                             ChatStore& chat, const PathFinder& paths,
                             const std::string& googleClientId)
{
    using namespace api_detail;
    using httplib::Request;
    using httplib::Response;
    using Session = TempStore::Session;

    PermanentDb*      D = &db;
    TempStore*        T = &temp;
    ChatStore*        C = &chat;
    const PathFinder* P = &paths;

    // ---------------- public config + Google sign-in ----------------

    const std::string gid = googleClientId;

    server.Get("/api/config", [gid](const Request&, Response& res)
    {
        reply(res, 200, json{ { "success", true }, { "google_client_id", gid } });
    });

    server.Post("/api/login/google", [D, T, gid](const Request& req, Response& res)
    {
#ifdef CPPHTTPLIB_OPENSSL_SUPPORT
        if (gid.empty())
            return reply(res, 501, fail("Google sign-in is not set up on this server."));

        std::string err;
        auto who = verifyGoogleIdToken(getString(parseBody(req), "credential"), gid, err);
        if (!who) return reply(res, 401, fail(err));

        UserInfo user = D->findOrCreateGoogleUser(who->sub, who->name);
        std::string token = T->createSession(user.id, user.username);
        reply(res, 200, json{
            { "success", true },
            { "token", token },
            { "user", { { "id", user.id }, { "username", user.username } } } });
#else
        (void)req; (void)D; (void)T; (void)gid;
        reply(res, 501, fail("This server was built without HTTPS support, so Google sign-in is unavailable."));
#endif
    });

    // ---------------- walking route (public, no login needed) ----------------
    // GET /api/route?from_lat=..&from_lng=..&to_lat=..&to_lng=..

    server.Get("/api/route", [P](const Request& req, Response& res)
    {
        double a, b, c, d;
        if (!queryNumber(req, "from_lat", a) || !queryNumber(req, "from_lng", b) ||
            !queryNumber(req, "to_lat", c)   || !queryNumber(req, "to_lng", d) ||
            !validLatLng(a, b) || !validLatLng(c, d))
            return reply(res, 400, fail("from_lat, from_lng, to_lat and to_lng are required numbers."));

        PathFinder::Route r = P->route({ a, b }, { c, d });

        json coords = json::array();
        for (const auto& p : r.coords) coords.push_back({ p.lat, p.lon });
        reply(res, 200, json{
            { "success", true },
            { "source", r.source },
            { "distance", std::llround(r.distance) },
            { "duration_seconds", std::llround(r.seconds) },
            { "coords", coords } });
    });

    // ---------------- global chat ----------------

    server.Get("/api/chat/global", authed(T, [C](const Request& req, Response& res, const Session&)
    {
        json list = json::array();
        for (const auto& m : C->since(queryId(req, "since")))
            list.push_back({ { "id", m.id }, { "from", m.fromName },
                             { "text", m.text }, { "sent_at", m.sentAt } });
        reply(res, 200, json{ { "success", true }, { "messages", list } });
    }));

    server.Post("/api/chat/global", authed(T, [C](const Request& req, Response& res, const Session& s)
    {
        std::string err = C->post(s.userId, s.username, getString(parseBody(req), "text"));
        if (!err.empty()) return reply(res, err.rfind("You are", 0) == 0 ? 429 : 400, fail(err));
        reply(res, 200, json{ { "success", true } });
    }));

    // ---------------- friend DMs ----------------

    server.Get("/api/chat/dm", authed(T, [D](const Request& req, Response& res, const Session& s)
    {
        auto other = D->findUser(req.get_param_value("with"));
        if (!other || !D->isFriend(s.userId, other->id))
            return reply(res, 404, fail("You can only read chats with your friends."));

        json list = json::array();
        for (const auto& m : D->messagesBetween(s.userId, other->id,
                                                static_cast<std::int64_t>(queryId(req, "since"))))
            list.push_back({ { "id", m.id },
                             { "from", m.fromId == s.userId ? s.username : other->username },
                             { "text", m.text }, { "sent_at", m.sentAt } });
        reply(res, 200, json{ { "success", true }, { "messages", list } });
    }));

    server.Post("/api/chat/dm", authed(T, [D, C](const Request& req, Response& res, const Session& s)
    {
        json b = parseBody(req);
        auto other = D->findUser(getString(b, "username"));
        if (!other || !D->isFriend(s.userId, other->id))
            return reply(res, 404, fail("You can only message your friends."));

        std::string text = ChatStore::clean(getString(b, "text"));
        if (text.empty()) return reply(res, 400, fail("Message is empty."));
        if (!C->allowSend(s.userId)) return reply(res, 429, fail("You are sending messages too fast."));

        D->addMessage(s.userId, other->id, text);
        reply(res, 200, json{ { "success", true } });
    }));

    // ---------------- group chats ----------------

    auto groupJson = [](const GroupInfo& g)
    {
        return json{ { "id", g.id }, { "name", g.name }, { "owner_id", g.ownerId }, { "members", g.members } };
    };
    auto groupIdOf = [](const json& body, const Request& req) -> std::int64_t
    {
        double v = 0;
        if (getNumber(body, "group_id", v) && v > 0) return static_cast<std::int64_t>(v);
        return static_cast<std::int64_t>(queryId(req, "group_id"));
    };

    server.Get("/api/groups", authed(T, [D, groupJson](const Request&, Response& res, const Session& s)
    {
        json list = json::array();
        for (const auto& g : D->listGroups(s.userId)) list.push_back(groupJson(g));
        reply(res, 200, json{ { "success", true }, { "groups", list } });
    }));

    // Body: { "name": "Study group", "members": ["friend1", "friend2"] }  (members must be your friends)
    server.Post("/api/groups", authed(T, [D](const Request& req, Response& res, const Session& s)
    {
        json b = parseBody(req);
        std::string name = ChatStore::clean(getString(b, "name"));
        if (name.empty()) return reply(res, 400, fail("Give the group a name."));
        if (name.size() > 30) name.resize(30);

        std::vector<std::int64_t> ids;
        if (b.contains("members") && b["members"].is_array())
        {
            if (b["members"].size() >= static_cast<size_t>(PermanentDb::MAX_GROUP_MEMBERS))
                return reply(res, 400, fail("A group can have at most 20 members."));
            for (const auto& m : b["members"])
            {
                if (!m.is_string()) continue;
                auto u = D->findUser(m.get<std::string>());
                if (!u || !D->isFriend(s.userId, u->id))
                    return reply(res, 400, fail("You can only add your friends to a group."));
                ids.push_back(u->id);
            }
        }
        std::int64_t gid = D->createGroup(s.userId, name, ids);
        reply(res, 201, json{ { "success", true }, { "id", gid } });
    }));

    // Any member can add one of THEIR friends.
    server.Post("/api/groups/add", authed(T, [D](const Request& req, Response& res, const Session& s)
    {
        json b = parseBody(req);
        double gidNum = 0;
        if (!getNumber(b, "group_id", gidNum)) return reply(res, 400, fail("group_id is required."));
        std::int64_t gid = static_cast<std::int64_t>(gidNum);

        if (!D->isGroupMember(gid, s.userId))
            return reply(res, 404, fail("You are not in that group."));
        auto u = D->findUser(getString(b, "username"));
        if (!u || !D->isFriend(s.userId, u->id))
            return reply(res, 400, fail("You can only add your friends to a group."));
        if (!D->addGroupMember(gid, u->id))
            return reply(res, 409, fail("Already in the group, or the group is full (20 members)."));
        reply(res, 200, json{ { "success", true } });
    }));

    server.Post("/api/groups/leave", authed(T, [D](const Request& req, Response& res, const Session& s)
    {
        double gidNum = 0;
        if (!getNumber(parseBody(req), "group_id", gidNum))
            return reply(res, 400, fail("group_id is required."));
        std::int64_t gid = static_cast<std::int64_t>(gidNum);
        if (!D->isGroupMember(gid, s.userId))
            return reply(res, 404, fail("You are not in that group."));
        D->leaveGroup(gid, s.userId);
        reply(res, 200, json{ { "success", true } });
    }));

    server.Get("/api/groups/messages", authed(T, [D, groupIdOf](const Request& req, Response& res, const Session& s)
    {
        std::int64_t gid = groupIdOf(json::object(), req);
        if (gid <= 0 || !D->isGroupMember(gid, s.userId))
            return reply(res, 404, fail("You are not in that group."));

        json list = json::array();
        for (const auto& m : D->groupMessages(gid, static_cast<std::int64_t>(queryId(req, "since"))))
            list.push_back({ { "id", m.id }, { "from", m.from }, { "text", m.text }, { "sent_at", m.sentAt } });
        reply(res, 200, json{ { "success", true }, { "messages", list } });
    }));

    server.Post("/api/groups/messages", authed(T, [D, C, groupIdOf](const Request& req, Response& res, const Session& s)
    {
        json b = parseBody(req);
        std::int64_t gid = groupIdOf(b, req);
        if (gid <= 0 || !D->isGroupMember(gid, s.userId))
            return reply(res, 404, fail("You are not in that group."));

        std::string text = ChatStore::clean(getString(b, "text"));
        if (text.empty()) return reply(res, 400, fail("Message is empty."));
        if (!C->allowSend(s.userId)) return reply(res, 429, fail("You are sending messages too fast."));

        D->addGroupMessage(gid, s.userId, text);
        reply(res, 200, json{ { "success", true } });
    }));
}

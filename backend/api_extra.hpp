#pragma once
// /api routes for walking routes and chat (global room + friend DMs).
// Call registerExtraApi(...) once from main(), after registerApi(...).

#include "api.hpp"
#include "chat_store.hpp"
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
                             ChatStore& chat, const PathFinder& paths)
{
    using namespace api_detail;
    using httplib::Request;
    using httplib::Response;
    using Session = TempStore::Session;

    PermanentDb*      D = &db;
    TempStore*        T = &temp;
    ChatStore*        C = &chat;
    const PathFinder* P = &paths;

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
}

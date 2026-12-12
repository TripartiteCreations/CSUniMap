// csu_seed: developer tool that makes fake users so the social features can be tested alone.
// Pure C++, same database and HTTP API as the server. Run `csu_seed help`.
//
//   csu_seed users --me alice [--count 6]   create fake users and relationships around "alice"
//   csu_seed live  [--count 6]              fake friends walk around campus, chat and answer DMs
//   csu_seed clean                          delete every test_* user
//
// All fake users are named test_<name> and share the password "password123".

#include "../backend/permanent_db.hpp"

#include <httplib.h>
#include <nlohmann/json.hpp>

#include <atomic>
#include <chrono>
#include <csignal>
#include <cstdlib>
#include <iostream>
#include <map>
#include <random>
#include <string>
#include <thread>
#include <vector>

#ifndef CSU_DB_PATH
#define CSU_DB_PATH "backend/data/csunimap.db"
#endif

using nlohmann::json;

namespace
{
    const char* PASSWORD = "password123";
    const char* PREFIX   = "test_";
    const std::vector<std::string> NAMES = {
        "ana", "ben", "carlo", "dina", "ella", "felix", "gina", "hugo", "iris", "jay" };

    // Who each fake user is to "me", repeating: friend, friend, friend, asks me, stranger, I asked them.
    enum class Role { Friend, Incoming, Stranger, Outgoing };
    Role roleOf(size_t i)
    {
        static const Role cycle[] = { Role::Friend, Role::Friend, Role::Friend,
                                      Role::Incoming, Role::Stranger, Role::Outgoing };
        return cycle[i % 6];
    }

    std::string botName(size_t i) { return std::string(PREFIX) + NAMES[i % NAMES.size()]; }

    std::map<std::string, std::string> parseArgs(int argc, char** argv, int from)
    {
        std::map<std::string, std::string> a;
        for (int i = from; i < argc; ++i)
        {
            std::string k = argv[i];
            if (k.rfind("--", 0) == 0) a[k.substr(2)] = (i + 1 < argc && std::string(argv[i + 1]).rfind("--", 0) != 0) ? argv[++i] : "1";
        }
        return a;
    }

    std::string opt(const std::map<std::string, std::string>& a, const char* k, const std::string& def)
    {
        auto it = a.find(k);
        return it == a.end() ? def : it->second;
    }

    size_t countOf(const std::map<std::string, std::string>& a)
    {
        int n = std::atoi(opt(a, "count", "6").c_str());
        return static_cast<size_t>(std::clamp(n, 1, static_cast<int>(NAMES.size())));
    }

    void usage()
    {
        std::cout <<
            "csu_seed - fake users for testing CSUniMap's social features\n\n"
            "  csu_seed users --me <username> [--count 6] [--db <file>]\n"
            "      Creates test_* users (password: password123) around your account:\n"
            "      friends (with a few chat messages), one friend request to you, one request\n"
            "      from you, one stranger, plus a group chat. Register <username> in the app first.\n\n"
            "  csu_seed live [--count 6] [--host 127.0.0.1] [--port 8080]\n"
            "      Logs the fake users in (server must be running). They share a moving location\n"
            "      around campus, post in global chat and reply to your DMs and group messages.\n"
            "      Ctrl+C to stop.\n\n"
            "  csu_seed clean [--db <file>]\n"
            "      Deletes every user whose name starts with test_.\n\n"
            "Default database: " CSU_DB_PATH "\n";
    }

    // ---------------- users ----------------
    int cmdUsers(const std::map<std::string, std::string>& a)
    {
        std::string me = opt(a, "me", "");
        if (me.empty()) { std::cerr << "Missing --me <your username>. Run `csu_seed help`.\n"; return 1; }

        PermanentDb db(opt(a, "db", CSU_DB_PATH));
        auto self = db.findUser(me);
        if (!self)
        {
            std::cerr << "No user named '" << me << "'. Create your account in the app first, then run this again.\n";
            return 1;
        }

        size_t n = countOf(a);
        std::vector<UserInfo> bots;
        for (size_t i = 0; i < n; ++i)
        {
            std::string name = botName(i);
            auto u = db.createUser(name, PASSWORD);
            if (!u) u = db.findUser(name);
            bots.push_back(*u);
        }

        std::vector<UserInfo> friends;
        for (size_t i = 0; i < n; ++i)
        {
            const UserInfo& b = bots[i];
            switch (roleOf(i))
            {
            case Role::Friend:
                db.requestFriend(b.id, me);
                db.acceptFriend(self->id, b.username);
                friends.push_back(b);
                std::cout << "  " << b.username << "  friend\n";
                break;
            case Role::Incoming:
                db.requestFriend(b.id, me);
                std::cout << "  " << b.username << "  sent you a friend request\n";
                break;
            case Role::Outgoing:
                db.requestFriend(self->id, b.username);
                std::cout << "  " << b.username << "  you sent them a request (pending)\n";
                break;
            case Role::Stranger:
                std::cout << "  " << b.username << "  stranger (search for this name to test adding)\n";
                break;
            }
        }

        if (!friends.empty() && db.messagesBetween(self->id, friends[0].id, 0, 1).empty())
        {
            db.addMessage(friends[0].id, self->id, "Hey! Are you on campus today?");
            db.addMessage(self->id, friends[0].id, "Yes, heading to the library later.");
            db.addMessage(friends[0].id, self->id, "Nice, let's meet there.");
        }
        if (friends.size() >= 2)
        {
            std::vector<std::int64_t> ids;
            for (size_t i = 0; i < friends.size() && i < 3; ++i) ids.push_back(friends[i].id);
            auto groups = db.listGroups(self->id);
            bool exists = false;
            for (const auto& g : groups) if (g.name == "Test Squad") exists = true;
            if (!exists)
            {
                auto gid = db.createGroup(self->id, "Test Squad", ids);
                db.addGroupMessage(gid, friends[0].id, "Welcome to the test group!");
                db.addGroupMessage(gid, friends[1].id, "Who is joining the study session?");
                std::cout << "  group 'Test Squad' created\n";
            }
        }
        std::cout << "\nDone. Log in as " << me << " and open Social. Fake users log in with password '"
                  << PASSWORD << "'.\nRun `csu_seed live` while the server is running to make them move and reply.\n";
        return 0;
    }

    int cmdClean(const std::map<std::string, std::string>& a)
    {
        PermanentDb db(opt(a, "db", CSU_DB_PATH));
        std::cout << "Deleted " << db.deleteUsersWithPrefix(PREFIX) << " test users.\n";
        return 0;
    }

    // ---------------- live ----------------
    std::atomic<bool> g_stop{ false };

    struct Bot
    {
        std::string name, token;
        double lat, lng;
        std::map<std::string, long long> lastDm;   // friend -> last seen message id
        std::map<long long, long long> lastGroup;  // group id -> last seen message id
        std::chrono::steady_clock::time_point nextGlobal;
    };

    json call(httplib::Client& c, const std::string& method, const std::string& path,
              const std::string& token, const json& body = json::object())
    {
        httplib::Headers h;
        if (!token.empty()) h.emplace("Authorization", "Bearer " + token);
        httplib::Result r(nullptr, httplib::Error::Unknown);
        if (method == "GET")         r = c.Get(path, h);
        else if (method == "DELETE") r = c.Delete(path, h);
        else                         r = c.Post(path, h, body.dump(), "application/json");
        if (!r) return json{ { "success", false }, { "error", "no connection" } };
        json j = json::parse(r->body, nullptr, false);
        return j.is_discarded() ? json{ { "success", false } } : j;
    }

    int cmdLive(const std::map<std::string, std::string>& a)
    {
        httplib::Client cli(opt(a, "host", "127.0.0.1"), std::atoi(opt(a, "port", "8080").c_str()));
        cli.set_connection_timeout(3);
        cli.set_read_timeout(5);

        std::mt19937 rng(std::random_device{}());
        auto uni = [&](double lo, double hi) { return std::uniform_real_distribution<double>(lo, hi)(rng); };

        // Around the main campus.
        const double CLAT = 8.9560, CLNG = 125.5975;
        std::vector<Bot> bots;
        for (size_t i = 0; i < countOf(a); ++i)
        {
            Bot b;
            b.name = botName(i);
            json r = call(cli, "POST", "/api/login", "", { { "username", b.name }, { "password", PASSWORD } });
            if (!r.value("success", false))
            {
                std::cerr << "Could not log in " << b.name << " (" << r.value("error", "?")
                          << "). Is the server running, and did you run `csu_seed users` first?\n";
                continue;
            }
            b.token = r["token"];
            b.lat = CLAT + uni(-0.0008, 0.0008);
            b.lng = CLNG + uni(-0.0008, 0.0008);
            b.nextGlobal = std::chrono::steady_clock::now() + std::chrono::seconds(5 + i * 7);
            bots.push_back(b);
            std::cout << "  " << b.name << " is online\n";
        }
        if (bots.empty()) return 1;

        static const char* LINES[] = {
            "Anyone at the library?", "Heading to the canteen, want anything?", "Class got cancelled!",
            "Lost a blue umbrella near the gym.", "Good luck on the exams everyone!",
            "Is the Learning Commons open late today?", "Meet at the Student Center?" };

        std::signal(SIGINT,  [](int) { g_stop = true; });
        std::signal(SIGTERM, [](int) { g_stop = true; });
        std::cout << "\nFake users are live. Press Ctrl+C to stop.\n";

        auto lastReplyAt = std::chrono::steady_clock::now();
        int tick = 0;
        while (!g_stop)
        {
            for (auto& b : bots)
            {
                if (g_stop) break;

                // walk a little and share the position (the server forgets it after 60 s)
                b.lat += uni(-0.00006, 0.00006);
                b.lng += uni(-0.00006, 0.00006);
                b.lat = std::clamp(b.lat, CLAT - 0.0016, CLAT + 0.0016);
                b.lng = std::clamp(b.lng, CLNG - 0.0016, CLNG + 0.0016);
                call(cli, "POST", "/api/location", b.token, { { "lat", b.lat }, { "lng", b.lng } });

                // answer direct messages (first look only records what is already there)
                json fr = call(cli, "GET", "/api/friends", b.token);
                if (fr.contains("friends"))
                    for (const auto& f : fr["friends"])
                    {
                        if (f.value("relation", "") != "friend") continue;
                        std::string other = f["username"];
                        bool first = !b.lastDm.count(other);
                        long long& last = b.lastDm[other];
                        json d = call(cli, "GET", "/api/chat/dm?with=" + other + "&since=" + std::to_string(last), b.token);
                        if (!d.contains("messages")) continue;
                        for (const auto& m : d["messages"])
                        {
                            last = m["id"];
                            if (!first && m["from"] != b.name)
                            {
                                std::string said = m["text"];
                                if (said.size() > 60) said.resize(60);
                                call(cli, "POST", "/api/chat/dm", b.token,
                                     { { "username", other }, { "text", "Got it! You said: " + said } });
                                std::cout << "  " << b.name << " replied to " << other << "\n";
                            }
                        }
                    }

                // answer group messages
                json gr = call(cli, "GET", "/api/groups", b.token);
                if (gr.contains("groups"))
                    for (const auto& g : gr["groups"])
                    {
                        long long gid = g["id"];
                        bool first = !b.lastGroup.count(gid);
                        long long& last = b.lastGroup[gid];
                        json d = call(cli, "GET", "/api/groups/messages?group_id=" + std::to_string(gid) +
                                      "&since=" + std::to_string(last), b.token);
                        if (!d.contains("messages")) continue;
                        for (const auto& m : d["messages"])
                        {
                            last = m["id"];
                            if (!first && m["from"] != b.name && m["from"].get<std::string>().rfind(PREFIX, 0) != 0)
                            {
                                call(cli, "POST", "/api/groups/messages", b.token,
                                     { { "group_id", gid }, { "text", "Sounds good from " + b.name } });
                                std::cout << "  " << b.name << " replied in group " << g["name"].get<std::string>() << "\n";
                            }
                        }
                    }

                // now and then say something in global chat
                if (std::chrono::steady_clock::now() >= b.nextGlobal)
                {
                    call(cli, "POST", "/api/chat/global", b.token,
                         { { "text", LINES[rng() % (sizeof LINES / sizeof *LINES)] } });
                    b.nextGlobal = std::chrono::steady_clock::now() + std::chrono::seconds(40 + rng() % 40);
                }
                std::this_thread::sleep_for(std::chrono::milliseconds(300));
            }
            (void)tick; (void)lastReplyAt;
            for (int i = 0; i < 40 && !g_stop; ++i) std::this_thread::sleep_for(std::chrono::milliseconds(100));
        }

        for (auto& b : bots) call(cli, "DELETE", "/api/location", b.token);
        std::cout << "\nStopped.\n";
        return 0;
    }
}

int main(int argc, char** argv)
{
    if (argc < 2) { usage(); return 1; }
    std::string cmd = argv[1];
    auto args = parseArgs(argc, argv, 2);
    try
    {
        if (cmd == "users") return cmdUsers(args);
        if (cmd == "live")  return cmdLive(args);
        if (cmd == "clean") return cmdClean(args);
        usage();
        return cmd == "help" || cmd == "--help" ? 0 : 1;
    }
    catch (const std::exception& e)
    {
        std::cerr << "Error: " << e.what() << "\n";
        return 1;
    }
}

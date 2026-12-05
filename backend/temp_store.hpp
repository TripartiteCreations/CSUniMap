#pragma once
// Temporary (in-memory) data. Lost on restart by design:
//   - login sessions (token -> user)
//   - live positions of users who are sharing their location
//   - pings / meet-up points sent to friends
// All public methods are thread-safe.

#include <sodium.h>

#include <chrono>
#include <cstdint>
#include <mutex>
#include <optional>
#include <string>
#include <unordered_map>
#include <vector>

class TempStore
{
public:
    using Clock = std::chrono::steady_clock;

    struct Session
    {
        std::string  token;
        std::int64_t userId;
        std::string  username;
        Clock::time_point expires;
    };

    struct Position
    {
        double lat;
        double lng;
        Clock::time_point updated;
    };

    struct Ping
    {
        std::uint64_t id;
        std::int64_t  fromId;
        std::string   fromName;
        std::int64_t  toId;
        double        lat;
        double        lng;
        std::string   label;
        Clock::time_point expires;
    };

    static constexpr std::chrono::hours   SESSION_TTL     = std::chrono::hours(12);
    static constexpr std::chrono::seconds POSITION_FRESH  = std::chrono::seconds(60); // "online"
    static constexpr std::chrono::minutes POSITION_KEEP   = std::chrono::minutes(5);
    static constexpr std::chrono::minutes PING_TTL        = std::chrono::minutes(15);

    // ---------- sessions ----------

    std::string createSession(std::int64_t userId, const std::string& username)
    {
        unsigned char raw[32];
        randombytes_buf(raw, sizeof raw);
        char hex[sizeof raw * 2 + 1];
        sodium_bin2hex(hex, sizeof hex, raw, sizeof raw);

        std::string token = hex;
        std::lock_guard<std::mutex> lock(mutex_);
        sessions_[token] = Session{ token, userId, username, Clock::now() + SESSION_TTL };
        return token;
    }

    // Sliding expiry: every valid use extends the session.
    std::optional<Session> getSession(const std::string& token)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        auto it = sessions_.find(token);
        if (it == sessions_.end()) return std::nullopt;
        if (it->second.expires <= Clock::now())
        {
            sessions_.erase(it);
            return std::nullopt;
        }
        it->second.expires = Clock::now() + SESSION_TTL;
        return it->second;
    }

    void destroySession(const std::string& token)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        sessions_.erase(token);
    }

    // ---------- live positions ----------

    void setPosition(std::int64_t userId, double lat, double lng)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        positions_[userId] = Position{ lat, lng, Clock::now() };
    }

    void clearPosition(std::int64_t userId)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        positions_.erase(userId);
    }

    // Only returns positions updated within POSITION_FRESH.
    std::optional<Position> getFreshPosition(std::int64_t userId)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        auto it = positions_.find(userId);
        if (it == positions_.end()) return std::nullopt;
        if (Clock::now() - it->second.updated > POSITION_FRESH) return std::nullopt;
        return it->second;
    }

    // ---------- pings (meet-up points) ----------

    // A new ping from the same sender to the same friend replaces the old one.
    std::uint64_t addPing(std::int64_t fromId, const std::string& fromName,
                          std::int64_t toId, double lat, double lng,
                          const std::string& label)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        for (auto it = pings_.begin(); it != pings_.end();)
            it = (it->fromId == fromId && it->toId == toId) ? pings_.erase(it) : it + 1;

        std::uint64_t id = ++nextPingId_;
        pings_.push_back(Ping{ id, fromId, fromName, toId, lat, lng, label,
                               Clock::now() + PING_TTL });
        return id;
    }

    std::vector<Ping> pingsFor(std::int64_t userId)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        std::vector<Ping> out;
        auto now = Clock::now();
        for (const auto& p : pings_)
            if (p.toId == userId && p.expires > now)
                out.push_back(p);
        return out;
    }

    bool dismissPing(std::int64_t userId, std::uint64_t pingId)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        for (auto it = pings_.begin(); it != pings_.end(); ++it)
            if (it->id == pingId && it->toId == userId)
            {
                pings_.erase(it);
                return true;
            }
        return false;
    }

    // ---------- housekeeping ----------

    void sweep()
    {
        std::lock_guard<std::mutex> lock(mutex_);
        auto now = Clock::now();

        for (auto it = sessions_.begin(); it != sessions_.end();)
            it = (it->second.expires <= now) ? sessions_.erase(it) : std::next(it);

        for (auto it = positions_.begin(); it != positions_.end();)
            it = (now - it->second.updated > POSITION_KEEP) ? positions_.erase(it) : std::next(it);

        for (auto it = pings_.begin(); it != pings_.end();)
            it = (it->expires <= now) ? pings_.erase(it) : it + 1;
    }

private:
    std::mutex mutex_;
    std::unordered_map<std::string, Session>      sessions_;
    std::unordered_map<std::int64_t, Position>    positions_;
    std::vector<Ping>                             pings_;
    std::uint64_t                                 nextPingId_ = 0;
};

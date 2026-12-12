#pragma once
// Global chat: a bounded in-memory room that everyone logged in can read and write.
// Lost on restart by design (like sessions and live positions). Friend DMs are
// stored permanently in PermanentDb instead. All public methods are thread-safe.

#include <chrono>
#include <cstdint>
#include <deque>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

class ChatStore
{
public:
    struct Message
    {
        std::uint64_t id;
        std::int64_t  fromId;
        std::string   fromName;
        std::string   text;
        std::int64_t  sentAt; // unix seconds
    };

    static constexpr size_t MAX_MESSAGES = 200;
    static constexpr size_t MAX_TEXT     = 300;
    static constexpr std::chrono::milliseconds MIN_GAP{ 1500 }; // per-user rate limit

    // Returns an empty string on success, otherwise the reason it was refused.
    std::string post(std::int64_t userId, const std::string& username, const std::string& rawText)
    {
        std::string text = clean(rawText);
        if (text.empty()) return "Message is empty.";

        std::lock_guard<std::mutex> lock(mutex_);
        if (!sendAllowedLocked(userId)) return "You are sending messages too fast.";

        auto wall = std::chrono::duration_cast<std::chrono::seconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();
        messages_.push_back({ ++nextId_, userId, username, text, wall });
        while (messages_.size() > MAX_MESSAGES) messages_.pop_front();
        return "";
    }

    // Shared rate limit for global chat and DMs. True if the user may send now.
    bool allowSend(std::int64_t userId)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        return sendAllowedLocked(userId);
    }

    // Messages with id > sinceId, oldest first.
    std::vector<Message> since(std::uint64_t sinceId)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        std::vector<Message> out;
        for (const auto& m : messages_)
            if (m.id > sinceId) out.push_back(m);
        return out;
    }

    // Trims, drops control characters, caps the length (in bytes, never cutting a UTF-8 character).
    static std::string clean(const std::string& in)
    {
        std::string s;
        for (unsigned char c : in)
            if (c >= 0x20 && c != 0x7f) s.push_back(static_cast<char>(c));
            else if (c == '\n' || c == '\t') s.push_back(' ');

        size_t b = s.find_first_not_of(' ');
        if (b == std::string::npos) return "";
        size_t e = s.find_last_not_of(' ');
        s = s.substr(b, e - b + 1);

        if (s.size() > MAX_TEXT)
        {
            size_t cut = MAX_TEXT;
            while (cut > 0 && (static_cast<unsigned char>(s[cut]) & 0xC0) == 0x80) --cut;
            s.resize(cut);
        }
        return s;
    }

private:
    // Returns true when sending is allowed (and records the send).
    bool sendAllowedLocked(std::int64_t userId)
    {
        auto now = std::chrono::steady_clock::now();
        auto it = lastPost_.find(userId);
        if (it != lastPost_.end() && now - it->second < MIN_GAP) return false;
        lastPost_[userId] = now;
        return true;
    }

    std::mutex mutex_;
    std::deque<Message> messages_;
    std::unordered_map<std::int64_t, std::chrono::steady_clock::time_point> lastPost_;
    std::uint64_t nextId_ = 0;
};

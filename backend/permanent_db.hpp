#pragma once
// Permanent storage (SQLite): users, password hashes, friendships.
// Survives server restarts. All public methods are thread-safe.

#include <sqlite3.h>
#include <sodium.h>

#include <cstdint>
#include <filesystem>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <vector>

struct UserInfo
{
    std::int64_t id;
    std::string  username;
};

struct FriendEntry
{
    std::int64_t id;
    std::string  username;
    std::string  relation; // "friend" | "incoming" | "outgoing"
};

struct DirectMessage
{
    std::int64_t id;
    std::int64_t fromId;
    std::string  text;
    std::int64_t sentAt; // unix seconds
};

class PermanentDb
{
public:
    explicit PermanentDb(const std::string& path)
    {
        if (sodium_init() < 0)
            throw std::runtime_error("libsodium init failed");

        std::filesystem::path p(path);
        if (p.has_parent_path())
            std::filesystem::create_directories(p.parent_path());

        if (sqlite3_open(path.c_str(), &db_) != SQLITE_OK)
        {
            std::string err = sqlite3_errmsg(db_);
            sqlite3_close(db_);
            db_ = nullptr;
            throw std::runtime_error("Could not open database: " + err);
        }

        exec("PRAGMA foreign_keys = ON;");
        exec("PRAGMA journal_mode = WAL;");
        exec(
            "CREATE TABLE IF NOT EXISTS users ("
            "  id            INTEGER PRIMARY KEY AUTOINCREMENT,"
            "  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,"
            "  password_hash TEXT NOT NULL,"
            "  created_at    INTEGER NOT NULL DEFAULT (strftime('%s','now'))"
            ");"
            "CREATE TABLE IF NOT EXISTS friendships ("
            "  requester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,"
            "  addressee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,"
            "  status       TEXT NOT NULL CHECK (status IN ('pending','accepted')),"
            "  PRIMARY KEY (requester_id, addressee_id)"
            ");"
            "CREATE TABLE IF NOT EXISTS messages ("
            "  id         INTEGER PRIMARY KEY AUTOINCREMENT,"
            "  from_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,"
            "  to_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,"
            "  body       TEXT NOT NULL,"
            "  created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))"
            ");"
            "CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages (from_id, to_id, id);");
    }

    ~PermanentDb()
    {
        if (db_) sqlite3_close(db_);
    }

    PermanentDb(const PermanentDb&) = delete;
    PermanentDb& operator=(const PermanentDb&) = delete;

    // ---------- users ----------

    // Returns nullopt if the username is already taken.
    std::optional<UserInfo> createUser(const std::string& username,
                                       const std::string& password)
    {
        // Hash outside the lock: it is deliberately slow.
        char hash[crypto_pwhash_STRBYTES];
        if (crypto_pwhash_str(hash, password.c_str(), password.size(),
                              crypto_pwhash_OPSLIMIT_INTERACTIVE,
                              crypto_pwhash_MEMLIMIT_INTERACTIVE) != 0)
            throw std::runtime_error("Out of memory while hashing password");

        std::lock_guard<std::mutex> lock(mutex_);

        if (findUserLocked(username))
            return std::nullopt;

        Stmt ins(db_, "INSERT INTO users (username, password_hash) VALUES (?1, ?2);");
        ins.text(1, username).text(2, hash);
        ins.step();

        return UserInfo{ sqlite3_last_insert_rowid(db_), username };
    }

    std::optional<UserInfo> verifyLogin(const std::string& username,
                                        const std::string& password)
    {
        std::string stored;
        UserInfo info;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            Stmt q(db_, "SELECT id, username, password_hash FROM users WHERE username = ?1;");
            q.text(1, username);
            if (!q.step()) return std::nullopt;
            info.id       = q.i64(0);
            info.username = q.str(1);
            stored        = q.str(2);
        }
        if (crypto_pwhash_str_verify(stored.c_str(), password.c_str(), password.size()) != 0)
            return std::nullopt;
        return info;
    }

    std::optional<UserInfo> findUser(const std::string& username)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        return findUserLocked(username);
    }

    // ---------- friends ----------

    // Returns: "not_found" | "self" | "already_friends" | "already_requested"
    //          | "accepted" (they had already asked you) | "requested"
    std::string requestFriend(std::int64_t me, const std::string& otherName)
    {
        std::lock_guard<std::mutex> lock(mutex_);

        auto other = findUserLocked(otherName);
        if (!other) return "not_found";
        if (other->id == me) return "self";

        bool exists = false;
        std::int64_t requester = 0;
        std::string status;
        {
            Stmt q(db_,
                "SELECT requester_id, status FROM friendships "
                "WHERE (requester_id = ?1 AND addressee_id = ?2) "
                "   OR (requester_id = ?2 AND addressee_id = ?1);");
            q.integer(1, me).integer(2, other->id);
            if (q.step())
            {
                exists    = true;
                requester = q.i64(0);
                status    = q.str(1);
            }
        }

        if (exists)
        {
            if (status == "accepted") return "already_friends";
            if (requester == me)      return "already_requested";

            Stmt up(db_,
                "UPDATE friendships SET status = 'accepted' "
                "WHERE requester_id = ?1 AND addressee_id = ?2;");
            up.integer(1, other->id).integer(2, me);
            up.step();
            return "accepted";
        }

        Stmt ins(db_,
            "INSERT INTO friendships (requester_id, addressee_id, status) "
            "VALUES (?1, ?2, 'pending');");
        ins.integer(1, me).integer(2, other->id);
        ins.step();
        return "requested";
    }

    bool acceptFriend(std::int64_t me, const std::string& otherName)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        auto other = findUserLocked(otherName);
        if (!other) return false;

        Stmt up(db_,
            "UPDATE friendships SET status = 'accepted' "
            "WHERE requester_id = ?1 AND addressee_id = ?2 AND status = 'pending';");
        up.integer(1, other->id).integer(2, me);
        up.step();
        return sqlite3_changes(db_) > 0;
    }

    // Unfriend, decline an incoming request, or cancel an outgoing one.
    bool removeFriend(std::int64_t me, const std::string& otherName)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        auto other = findUserLocked(otherName);
        if (!other) return false;

        Stmt del(db_,
            "DELETE FROM friendships "
            "WHERE (requester_id = ?1 AND addressee_id = ?2) "
            "   OR (requester_id = ?2 AND addressee_id = ?1);");
        del.integer(1, me).integer(2, other->id);
        del.step();
        return sqlite3_changes(db_) > 0;
    }

    std::vector<FriendEntry> listFriends(std::int64_t me)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        std::vector<FriendEntry> out;

        Stmt q(db_,
            "SELECT u.id, u.username, "
            "  CASE WHEN f.status = 'accepted' THEN 'friend' "
            "       WHEN f.requester_id = ?1   THEN 'outgoing' "
            "       ELSE 'incoming' END "
            "FROM friendships f "
            "JOIN users u ON u.id = CASE WHEN f.requester_id = ?1 "
            "                            THEN f.addressee_id ELSE f.requester_id END "
            "WHERE f.requester_id = ?1 OR f.addressee_id = ?1 "
            "ORDER BY u.username;");
        q.integer(1, me);
        while (q.step())
            out.push_back({ q.i64(0), q.str(1), q.str(2) });
        return out;
    }

    bool isFriend(std::int64_t a, std::int64_t b)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        Stmt q(db_,
            "SELECT 1 FROM friendships WHERE status = 'accepted' AND "
            "((requester_id = ?1 AND addressee_id = ?2) OR "
            " (requester_id = ?2 AND addressee_id = ?1));");
        q.integer(1, a).integer(2, b);
        return q.step();
    }

    // ---------- direct messages (friends only; the caller checks isFriend) ----------

    std::int64_t addMessage(std::int64_t from, std::int64_t to, const std::string& text)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        Stmt ins(db_, "INSERT INTO messages (from_id, to_id, body) VALUES (?1, ?2, ?3);");
        ins.integer(1, from).integer(2, to).text(3, text);
        ins.step();
        return sqlite3_last_insert_rowid(db_);
    }

    // Conversation between a and b with id > sinceId, oldest first (at most `limit`, the newest ones).
    std::vector<DirectMessage> messagesBetween(std::int64_t a, std::int64_t b,
                                               std::int64_t sinceId, int limit = 100)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        std::vector<DirectMessage> out;
        Stmt q(db_,
            "SELECT id, from_id, body, created_at FROM ("
            "  SELECT id, from_id, body, created_at FROM messages "
            "  WHERE id > ?3 AND ((from_id = ?1 AND to_id = ?2) OR (from_id = ?2 AND to_id = ?1)) "
            "  ORDER BY id DESC LIMIT ?4) ORDER BY id ASC;");
        q.integer(1, a).integer(2, b).integer(3, sinceId).integer(4, limit);
        while (q.step())
            out.push_back({ q.i64(0), q.i64(1), q.str(2), q.i64(3) });
        return out;
    }

private:
    class Stmt
    {
    public:
        Stmt(sqlite3* db, const char* sql)
        {
            if (sqlite3_prepare_v2(db, sql, -1, &s_, nullptr) != SQLITE_OK)
                throw std::runtime_error(sqlite3_errmsg(db));
        }
        ~Stmt() { sqlite3_finalize(s_); }
        Stmt(const Stmt&) = delete;
        Stmt& operator=(const Stmt&) = delete;

        Stmt& text(int i, const std::string& v)
        {
            sqlite3_bind_text(s_, i, v.c_str(), static_cast<int>(v.size()), SQLITE_TRANSIENT);
            return *this;
        }
        Stmt& integer(int i, std::int64_t v)
        {
            sqlite3_bind_int64(s_, i, v);
            return *this;
        }
        bool step()
        {
            int rc = sqlite3_step(s_);
            if (rc == SQLITE_ROW)  return true;
            if (rc == SQLITE_DONE) return false;
            throw std::runtime_error(sqlite3_errmsg(sqlite3_db_handle(s_)));
        }
        std::int64_t i64(int c) { return sqlite3_column_int64(s_, c); }
        std::string str(int c)
        {
            const unsigned char* t = sqlite3_column_text(s_, c);
            return t ? reinterpret_cast<const char*>(t) : "";
        }
    private:
        sqlite3_stmt* s_ = nullptr;
    };

    void exec(const char* sql)
    {
        char* err = nullptr;
        if (sqlite3_exec(db_, sql, nullptr, nullptr, &err) != SQLITE_OK)
        {
            std::string msg = err ? err : "unknown error";
            sqlite3_free(err);
            throw std::runtime_error("SQLite: " + msg);
        }
    }

    std::optional<UserInfo> findUserLocked(const std::string& username)
    {
        Stmt q(db_, "SELECT id, username FROM users WHERE username = ?1;");
        q.text(1, username);
        if (!q.step()) return std::nullopt;
        return UserInfo{ q.i64(0), q.str(1) };
    }

    sqlite3*   db_ = nullptr;
    std::mutex mutex_;
};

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

struct GroupInfo
{
    std::int64_t             id;
    std::string              name;
    std::int64_t             ownerId;
    std::vector<std::string> members; // usernames
};

struct GroupMessage
{
    std::int64_t id;
    std::string  from;
    std::string  text;
    std::int64_t sentAt;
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

        sqlite3_busy_timeout(db_, 3000); // wait instead of failing if another process (csu_seed) writes at the same time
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
            "CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages (from_id, to_id, id);"
            "CREATE TABLE IF NOT EXISTS chat_groups ("
            "  id         INTEGER PRIMARY KEY AUTOINCREMENT,"
            "  name       TEXT NOT NULL,"
            "  owner_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,"
            "  created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))"
            ");"
            "CREATE TABLE IF NOT EXISTS group_members ("
            "  group_id INTEGER NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,"
            "  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,"
            "  joined_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),"
            "  PRIMARY KEY (group_id, user_id)"
            ");"
            "CREATE TABLE IF NOT EXISTS group_messages ("
            "  id         INTEGER PRIMARY KEY AUTOINCREMENT,"
            "  group_id   INTEGER NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,"
            "  from_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,"
            "  body       TEXT NOT NULL,"
            "  created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))"
            ");"
            "CREATE INDEX IF NOT EXISTS idx_group_messages ON group_messages (group_id, id);");

        // Databases created before Google login existed get the new column here.
        if (!hasColumn("users", "google_sub"))
            exec("ALTER TABLE users ADD COLUMN google_sub TEXT;");
        exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google ON users (google_sub) "
             "WHERE google_sub IS NOT NULL;");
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
        if (stored == kNoPassword) return std::nullopt; // Google-only account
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

    // Dev tool only (csu_seed clean): deletes users whose name starts with `prefix`, with their
    // friendships, messages and group memberships (foreign keys cascade). Returns how many.
    int deleteUsersWithPrefix(const std::string& prefix)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        std::string like;
        for (char c : prefix)
        {
            if (c == '%' || c == '_' || c == '\\') like.push_back('\\');
            like.push_back(c);
        }
        like.push_back('%');
        Stmt del(db_, "DELETE FROM users WHERE username LIKE ?1 ESCAPE '\\';");
        del.text(1, like);
        del.step();
        return sqlite3_changes(db_);
    }

    // ---------- Google accounts ----------

    // Finds the account linked to this Google id, or creates one with a free username
    // derived from the Google display name. Google-only accounts have no password.
    UserInfo findOrCreateGoogleUser(const std::string& sub, const std::string& displayName)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        {
            Stmt q(db_, "SELECT id, username FROM users WHERE google_sub = ?1;");
            q.text(1, sub);
            if (q.step()) return UserInfo{ q.i64(0), q.str(1) };
        }

        std::string base;
        for (unsigned char c : displayName)
            if (std::isalnum(c) || c == '_') base.push_back(static_cast<char>(c));
        if (base.size() > 14) base.resize(14);
        if (base.size() < 3) base = "student";

        std::string name = base;
        for (int i = 0; findUserLocked(name); ++i)
        {
            unsigned int n = randombytes_uniform(10000);
            name = base + std::to_string(n);
            if (i > 50) throw std::runtime_error("Could not find a free username");
        }

        Stmt ins(db_, "INSERT INTO users (username, password_hash, google_sub) VALUES (?1, ?2, ?3);");
        ins.text(1, name).text(2, kNoPassword).text(3, sub);
        ins.step();
        return UserInfo{ sqlite3_last_insert_rowid(db_), name };
    }

    // ---------- group chats ----------

    static constexpr int MAX_GROUP_MEMBERS = 20;

    // The owner is always a member. memberIds should already be checked (friends of the owner).
    std::int64_t createGroup(std::int64_t owner, const std::string& name,
                             const std::vector<std::int64_t>& memberIds)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        exec("BEGIN;");
        try
        {
            Stmt g(db_, "INSERT INTO chat_groups (name, owner_id) VALUES (?1, ?2);");
            g.text(1, name).integer(2, owner);
            g.step();
            std::int64_t gid = sqlite3_last_insert_rowid(db_);

            auto addMember = [&](std::int64_t uid)
            {
                Stmt m(db_, "INSERT OR IGNORE INTO group_members (group_id, user_id) VALUES (?1, ?2);");
                m.integer(1, gid).integer(2, uid);
                m.step();
            };
            addMember(owner);
            for (auto id : memberIds) addMember(id);

            exec("COMMIT;");
            return gid;
        }
        catch (...)
        {
            sqlite3_exec(db_, "ROLLBACK;", nullptr, nullptr, nullptr);
            throw;
        }
    }

    std::vector<GroupInfo> listGroups(std::int64_t userId)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        std::vector<GroupInfo> out;
        {
            Stmt q(db_,
                "SELECT g.id, g.name, g.owner_id FROM chat_groups g "
                "JOIN group_members m ON m.group_id = g.id WHERE m.user_id = ?1 "
                "ORDER BY g.name COLLATE NOCASE;");
            q.integer(1, userId);
            while (q.step()) out.push_back({ q.i64(0), q.str(1), q.i64(2), {} });
        }
        for (auto& g : out) g.members = memberNamesLocked(g.id);
        return out;
    }

    std::optional<GroupInfo> getGroup(std::int64_t groupId)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        Stmt q(db_, "SELECT id, name, owner_id FROM chat_groups WHERE id = ?1;");
        q.integer(1, groupId);
        if (!q.step()) return std::nullopt;
        GroupInfo g{ q.i64(0), q.str(1), q.i64(2), {} };
        g.members = memberNamesLocked(g.id);
        return g;
    }

    bool isGroupMember(std::int64_t groupId, std::int64_t userId)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        Stmt q(db_, "SELECT 1 FROM group_members WHERE group_id = ?1 AND user_id = ?2;");
        q.integer(1, groupId).integer(2, userId);
        return q.step();
    }

    // false if the group is full or the user is already in it.
    bool addGroupMember(std::int64_t groupId, std::int64_t userId)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        {
            Stmt c(db_, "SELECT COUNT(*) FROM group_members WHERE group_id = ?1;");
            c.integer(1, groupId);
            if (c.step() && c.i64(0) >= MAX_GROUP_MEMBERS) return false;
        }
        Stmt ins(db_, "INSERT OR IGNORE INTO group_members (group_id, user_id) VALUES (?1, ?2);");
        ins.integer(1, groupId).integer(2, userId);
        ins.step();
        return sqlite3_changes(db_) > 0;
    }

    // Leaves the group. The group is deleted when empty; ownership passes to the longest-standing member.
    void leaveGroup(std::int64_t groupId, std::int64_t userId)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        {
            Stmt del(db_, "DELETE FROM group_members WHERE group_id = ?1 AND user_id = ?2;");
            del.integer(1, groupId).integer(2, userId);
            del.step();
        }
        Stmt next(db_,
            "SELECT user_id FROM group_members WHERE group_id = ?1 ORDER BY joined_at, user_id LIMIT 1;");
        next.integer(1, groupId);
        if (!next.step())
        {
            Stmt drop(db_, "DELETE FROM chat_groups WHERE id = ?1;");
            drop.integer(1, groupId);
            drop.step();
            return;
        }
        std::int64_t heir = next.i64(0);
        Stmt up(db_, "UPDATE chat_groups SET owner_id = ?2 WHERE id = ?1 AND owner_id = ?3;");
        up.integer(1, groupId).integer(2, heir).integer(3, userId);
        up.step();
    }

    std::int64_t addGroupMessage(std::int64_t groupId, std::int64_t from, const std::string& text)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        Stmt ins(db_, "INSERT INTO group_messages (group_id, from_id, body) VALUES (?1, ?2, ?3);");
        ins.integer(1, groupId).integer(2, from).text(3, text);
        ins.step();
        return sqlite3_last_insert_rowid(db_);
    }

    std::vector<GroupMessage> groupMessages(std::int64_t groupId, std::int64_t sinceId, int limit = 100)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        std::vector<GroupMessage> out;
        Stmt q(db_,
            "SELECT id, from_name, body, created_at FROM ("
            "  SELECT m.id AS id, u.username AS from_name, m.body AS body, m.created_at AS created_at "
            "  FROM group_messages m JOIN users u ON u.id = m.from_id "
            "  WHERE m.group_id = ?1 AND m.id > ?2 ORDER BY m.id DESC LIMIT ?3) ORDER BY id ASC;");
        q.integer(1, groupId).integer(2, sinceId).integer(3, limit);
        while (q.step()) out.push_back({ q.i64(0), q.str(1), q.str(2), q.i64(3) });
        return out;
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

    static constexpr const char* kNoPassword = "!"; // never matches a real password hash

    bool hasColumn(const char* table, const char* column)
    {
        Stmt q(db_, (std::string("PRAGMA table_info(") + table + ");").c_str());
        while (q.step())
            if (q.str(1) == column) return true;
        return false;
    }

    std::vector<std::string> memberNamesLocked(std::int64_t groupId)
    {
        std::vector<std::string> names;
        Stmt q(db_,
            "SELECT u.username FROM group_members m JOIN users u ON u.id = m.user_id "
            "WHERE m.group_id = ?1 ORDER BY u.username COLLATE NOCASE;");
        q.integer(1, groupId);
        while (q.step()) names.push_back(q.str(0));
        return names;
    }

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

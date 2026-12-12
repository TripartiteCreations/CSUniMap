#pragma once
// Google Sign-In (pure C++). The browser gets an ID token from Google Identity Services and
// sends it to POST /api/login/google. We ask Google to verify the signature
// (https://oauth2.googleapis.com/tokeninfo), then check the claims ourselves:
//   - aud must be OUR client id (a token issued for another app is rejected)
//   - iss must be Google
//   - the token must not be expired
//   - the email must be verified
// Needs OpenSSL (CPPHTTPLIB_OPENSSL_SUPPORT is defined in backend/CMakeLists.txt).

#include <nlohmann/json.hpp>

#include <cstdlib>
#include <ctime>
#include <optional>
#include <string>

struct GoogleIdentity
{
    std::string sub;   // Google's stable, unique user id
    std::string name;  // display name (may be empty)
    std::string email;
};

namespace google_auth_detail
{
    // tokeninfo returns every value as a string; accept real JSON types too.
    inline std::string asString(const nlohmann::json& j, const char* key)
    {
        if (!j.contains(key)) return "";
        const auto& v = j[key];
        if (v.is_string())  return v.get<std::string>();
        if (v.is_boolean()) return v.get<bool>() ? "true" : "false";
        if (v.is_number())  return std::to_string(v.get<long long>());
        return "";
    }

    inline std::string urlEncode(const std::string& s)
    {
        static const char* hex = "0123456789ABCDEF";
        std::string out;
        for (unsigned char c : s)
        {
            if (std::isalnum(c) || c == '-' || c == '_' || c == '.' || c == '~') out.push_back(static_cast<char>(c));
            else { out.push_back('%'); out.push_back(hex[c >> 4]); out.push_back(hex[c & 15]); }
        }
        return out;
    }
}

// Pure claim checks, separate from the network call so they can be tested on their own.
inline std::optional<GoogleIdentity> checkGoogleClaims(const nlohmann::json& claims,
                                                       const std::string& clientId,
                                                       long long nowSeconds,
                                                       std::string& error)
{
    using google_auth_detail::asString;

    if (!claims.is_object() || claims.contains("error"))
    {
        error = "Google did not accept this sign-in.";
        return std::nullopt;
    }
    if (clientId.empty() || asString(claims, "aud") != clientId)
    {
        error = "This sign-in was issued for a different app.";
        return std::nullopt;
    }
    std::string iss = asString(claims, "iss");
    if (iss != "accounts.google.com" && iss != "https://accounts.google.com")
    {
        error = "Unexpected token issuer.";
        return std::nullopt;
    }
    long long exp = std::strtoll(asString(claims, "exp").c_str(), nullptr, 10);
    if (exp <= nowSeconds)
    {
        error = "This sign-in has expired. Please try again.";
        return std::nullopt;
    }
    if (asString(claims, "email_verified") != "true")
    {
        error = "Your Google email address is not verified.";
        return std::nullopt;
    }
    GoogleIdentity id{ asString(claims, "sub"), asString(claims, "name"), asString(claims, "email") };
    if (id.sub.empty())
    {
        error = "Google sign-in had no user id.";
        return std::nullopt;
    }
    return id;
}

#ifdef CPPHTTPLIB_OPENSSL_SUPPORT
#include <httplib.h>

inline std::optional<GoogleIdentity> verifyGoogleIdToken(const std::string& idToken,
                                                         const std::string& clientId,
                                                         std::string& error)
{
    if (idToken.empty() || idToken.size() > 4096)
    {
        error = "Missing Google credential.";
        return std::nullopt;
    }

    httplib::SSLClient cli("oauth2.googleapis.com");
    cli.set_connection_timeout(5);
    cli.set_read_timeout(5);
    cli.enable_server_certificate_verification(true);

    auto res = cli.Get("/tokeninfo?id_token=" + google_auth_detail::urlEncode(idToken));
    if (!res)
    {
        error = "Could not reach Google to verify the sign-in.";
        return std::nullopt;
    }
    if (res->status != 200)
    {
        error = "Google did not accept this sign-in.";
        return std::nullopt;
    }
    nlohmann::json claims = nlohmann::json::parse(res->body, nullptr, false);
    if (claims.is_discarded())
    {
        error = "Unreadable response from Google.";
        return std::nullopt;
    }
    return checkGoogleClaims(claims, clientId, static_cast<long long>(std::time(nullptr)), error);
}
#endif

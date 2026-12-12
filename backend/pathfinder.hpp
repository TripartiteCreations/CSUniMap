#pragma once
// Walking-route finder over the campus path network (pure C++).
// The graph is built from the highway ways (footway, service, steps, ...) in the OSM
// Overpass JSON served by the backend. Routes use A* with a straight-line heuristic.
// If the map has no usable paths, or a point is too far from any path, the route
// falls back to a straight line so the caller always gets an answer.

#include <nlohmann/json.hpp>

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <fstream>
#include <functional>
#include <queue>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

class PathFinder
{
public:
    struct Point
    {
        double lat = 0;
        double lon = 0;
    };

    struct Route
    {
        std::vector<Point> coords;
        double      distance = 0;   // metres
        double      seconds  = 0;
        std::string source;         // "paths" | "straight"
    };

    static constexpr double WALK_SPEED = 1.4;   // m/s
    static constexpr double MAX_SNAP_M = 120.0; // farther than this from a path -> straight line

    // Returns false if the file cannot be read or holds no path network.
    bool load(const std::string& file)
    {
        std::ifstream in(file);
        if (!in.is_open()) return false;

        nlohmann::json data = nlohmann::json::parse(in, nullptr, false);
        if (data.is_discarded()) return false;

        std::vector<std::vector<Point>> lines = extractLines(data);

        std::vector<Node> nodes;
        std::unordered_map<std::string, int> index;

        auto addNode = [&](const Point& p)
        {
            char key[64];
            std::snprintf(key, sizeof key, "%.7f,%.7f", p.lat, p.lon);
            auto it = index.find(key);
            if (it != index.end()) return it->second;
            int id = static_cast<int>(nodes.size());
            nodes.push_back({ p.lat, p.lon, {} });
            index.emplace(key, id);
            return id;
        };

        for (const auto& line : lines)
            for (size_t i = 0; i + 1 < line.size(); ++i)
            {
                int a = addNode(line[i]);
                int b = addNode(line[i + 1]);
                if (a == b) continue;
                double d = haversine(line[i], line[i + 1]);
                nodes[a].edges.push_back({ b, d });
                nodes[b].edges.push_back({ a, d });
            }

        if (nodes.empty()) return false;

        // Keep only the largest connected network so every snapped point can reach every other.
        std::vector<int> comp(nodes.size(), -1);
        std::vector<int> sizes;
        for (size_t s = 0; s < nodes.size(); ++s)
        {
            if (comp[s] != -1) continue;
            int id = static_cast<int>(sizes.size()), size = 0;
            std::vector<int> stack{ static_cast<int>(s) };
            comp[s] = id;
            while (!stack.empty())
            {
                int u = stack.back();
                stack.pop_back();
                ++size;
                for (const auto& e : nodes[u].edges)
                    if (comp[e.to] == -1)
                    {
                        comp[e.to] = id;
                        stack.push_back(e.to);
                    }
            }
            sizes.push_back(size);
        }
        int main = static_cast<int>(std::max_element(sizes.begin(), sizes.end()) - sizes.begin());

        std::vector<int> remap(nodes.size(), -1);
        std::vector<Node> kept;
        for (size_t i = 0; i < nodes.size(); ++i)
            if (comp[i] == main)
            {
                remap[i] = static_cast<int>(kept.size());
                kept.push_back({ nodes[i].lat, nodes[i].lon, {} });
            }
        segs_.clear();
        for (size_t i = 0; i < nodes.size(); ++i)
        {
            if (remap[i] < 0) continue;
            for (const auto& e : nodes[i].edges)
            {
                kept[remap[i]].edges.push_back({ remap[e.to], e.d });
                if (static_cast<int>(i) < e.to) segs_.push_back({ remap[i], remap[e.to] });
            }
        }
        nodes_ = std::move(kept);
        return true;
    }

    bool hasGraph() const { return !nodes_.empty(); }
    size_t nodeCount() const { return nodes_.size(); }

    Route route(const Point& from, const Point& to) const
    {
        if (hasGraph())
        {
            Route r;
            if (pathRoute(from, to, r)) return r;
        }
        return straightRoute(from, to);
    }

    static double haversine(const Point& a, const Point& b)
    {
        constexpr double R = 6371000.0;
        auto rad = [](double d) { return d * M_PI / 180.0; };
        double dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
        double h = std::sin(dLat / 2) * std::sin(dLat / 2) +
                   std::cos(rad(a.lat)) * std::cos(rad(b.lat)) *
                   std::sin(dLon / 2) * std::sin(dLon / 2);
        return 2 * R * std::asin(std::sqrt(h));
    }

private:
    struct Edge { int to; double d; };
    struct Node { double lat, lon; std::vector<Edge> edges; };
    struct Snap { double dist; int a, b; Point p; };

    std::vector<Node> nodes_;
    std::vector<std::pair<int, int>> segs_;

    static std::vector<std::vector<Point>> extractLines(const nlohmann::json& data)
    {
        std::vector<std::vector<Point>> lines;
        auto num = [](const nlohmann::json& j, const char* k) { return j.at(k).get<double>(); };

        if (data.contains("elements") && data["elements"].is_array())
        {
            for (const auto& el : data["elements"])
            {
                if (!el.contains("tags") || !el["tags"].contains("highway")) continue;
                if (!el.contains("geometry") || !el["geometry"].is_array()) continue;
                std::vector<Point> line;
                for (const auto& g : el["geometry"])
                    if (g.contains("lat") && g.contains("lon"))
                        line.push_back({ num(g, "lat"), num(g, "lon") });
                if (line.size() > 1) lines.push_back(std::move(line));
            }
        }
        else if (data.contains("features") && data["features"].is_array())
        {
            for (const auto& f : data["features"])
            {
                if (!f.contains("properties") || !f["properties"].contains("highway")) continue;
                const auto& g = f["geometry"];
                if (g.value("type", "") != "LineString") continue;
                std::vector<Point> line;
                for (const auto& c : g["coordinates"])
                    line.push_back({ c[1].get<double>(), c[0].get<double>() });
                if (line.size() > 1) lines.push_back(std::move(line));
            }
        }
        return lines;
    }

    // Nearest point on any path segment (planar approximation, fine at campus scale).
    bool snap(const Point& p, Snap& best) const
    {
        bool found = false;
        double k = std::cos(p.lat * M_PI / 180.0);
        for (const auto& [ia, ib] : segs_)
        {
            const Node& A = nodes_[ia];
            const Node& B = nodes_[ib];
            double ax = (A.lon - p.lon) * 111320 * k, ay = (A.lat - p.lat) * 110574;
            double bx = (B.lon - p.lon) * 111320 * k, by = (B.lat - p.lat) * 110574;
            double dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
            double t = len2 > 0 ? std::clamp(-(ax * dx + ay * dy) / len2, 0.0, 1.0) : 0.0;
            double dist = std::hypot(ax + t * dx, ay + t * dy);
            if (!found || dist < best.dist)
            {
                best = { dist, ia, ib, { A.lat + t * (B.lat - A.lat), A.lon + t * (B.lon - A.lon) } };
                found = true;
            }
        }
        return found;
    }

    bool pathRoute(const Point& P, const Point& Q, Route& out) const
    {
        Snap s{}, t{};
        if (!snap(P, s) || !snap(Q, t)) return false;
        if (s.dist > MAX_SNAP_M || t.dist > MAX_SNAP_M) return false;

        // Two temporary nodes (S, T) joined to the ends of the segments they sit on.
        const int n = static_cast<int>(nodes_.size());
        const int S = n, T = n + 1;
        std::unordered_map<int, std::vector<Edge>> extra;
        auto link = [&](int u, int v, double d)
        {
            extra[u].push_back({ v, d });
            extra[v].push_back({ u, d });
        };
        auto pt = [&](int id) -> Point
        {
            if (id == S) return s.p;
            if (id == T) return t.p;
            return { nodes_[id].lat, nodes_[id].lon };
        };
        link(S, s.a, haversine(s.p, pt(s.a)));
        link(S, s.b, haversine(s.p, pt(s.b)));
        link(T, t.a, haversine(t.p, pt(t.a)));
        link(T, t.b, haversine(t.p, pt(t.b)));
        if (s.a == t.a && s.b == t.b) link(S, T, haversine(s.p, t.p));

        // A*
        const double INF = 1e18;
        std::vector<double> g(n + 2, INF);
        std::vector<int> prev(n + 2, -1);
        std::vector<char> closed(n + 2, 0);
        using QItem = std::pair<double, int>;
        std::priority_queue<QItem, std::vector<QItem>, std::greater<QItem>> open;

        g[S] = 0;
        open.push({ haversine(s.p, t.p), S });

        auto relax = [&](int u, const Edge& e)
        {
            double nd = g[u] + e.d;
            if (nd < g[e.to])
            {
                g[e.to] = nd;
                prev[e.to] = u;
                open.push({ nd + haversine(pt(e.to), t.p), e.to });
            }
        };

        while (!open.empty())
        {
            int u = open.top().second;
            open.pop();
            if (closed[u]) continue;
            closed[u] = 1;
            if (u == T) break;
            if (u < n) for (const auto& e : nodes_[u].edges) relax(u, e);
            auto it = extra.find(u);
            if (it != extra.end()) for (const auto& e : it->second) relax(u, e);
        }
        if (g[T] >= INF) return false;

        std::vector<int> ids;
        for (int k = T; k != -1; k = prev[k]) ids.push_back(k);
        std::reverse(ids.begin(), ids.end());

        out = Route{};
        out.coords.push_back(P);
        for (int id : ids) out.coords.push_back(pt(id));
        out.coords.push_back(Q);
        for (size_t i = 0; i + 1 < out.coords.size(); ++i)
            out.distance += haversine(out.coords[i], out.coords[i + 1]);
        out.seconds = out.distance / WALK_SPEED;
        out.source = "paths";
        return true;
    }

    static Route straightRoute(const Point& a, const Point& b)
    {
        Route r;
        r.coords = { a, b };
        r.distance = haversine(a, b);
        r.seconds = r.distance / WALK_SPEED;
        r.source = "straight";
        return r;
    }
};

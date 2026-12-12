# CSUniMap

**CSUniMap** is a campus mapping project focused on creating an interactive digital map of the **Caraga State University (CSU) Main Campus**.

The project is currently in its early development stage, with the initial work focused on establishing the project's core structure, map data, and web interface.

## Project Goals

The primary goal of CSUniMap is to provide a simple and accessible way for students and visitors to explore the CSU Main Campus and locate important areas and facilities.

## Planned Development

The project is planned to develop progressively through the following stages:

* [ ] Establish the core application and server
* [ ] Develop the initial campus map
* [ ] Integrate campus roads and pathways
* [ ] Add campus buildings and locations
* [ ] Implement interactive map navigation
* [ ] Add information for selected buildings and locations
* [ ] Add designated meeting or hangout locations
* [ ] Improve the overall user interface and experience
* [ ] Conduct testing and refinement

Additional features may be considered as development progresses and as project requirements allow.

## Features

* Interactive campus map (MapLibre GL) with search, categories and 3D buildings
* **Walking routes**: A* pathfinding over the campus paths, computed by the C++ server (`GET /api/route`), with an offline fallback in the browser
* **Accounts and friends**: register/login, friend requests, opt-in live location sharing
* **Meet-up points**: send a building or a spot on the map to a friend; they can walk a route to it
* **Sign-in**: username/password or Google
* **Chat**: separate tabs for a global room, private messages between friends, and group chats

## Build and run

The whole backend (web server, API, database, pathfinding) is C++. There is no Python.

```bash
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build
./build/backend/CSU_Minimap_Server
```

Then open <http://localhost:8080>. The server also serves the `frontend/` folder and sends
`Cache-Control: no-store`, so edits show up on refresh.

Needs a C++20 compiler, CMake 3.20+, and the sqlite3 and libsodium development packages.
cpp-httplib and nlohmann/json are downloaded automatically. On Windows with Visual Studio the
vcpkg preset in `CMakePresets.json` is used instead.

Termux: `pkg install clang cmake make pkg-config libsodium libsqlite openssl git`.

### Test the social features with fake users

`csu_seed` is built together with the server. Create your own account in the app first, then:

```bash
./build/backend/csu_seed users --me <your username>   # fake friends, requests, a group and some messages
./build/backend/csu_seed live                          # (server running) fake friends move around campus,
                                                       # chat, and answer your DMs and group messages
./build/backend/csu_seed clean                         # remove every test_* user
```

Fake users are named `test_ana`, `test_ben`, ... with the password `password123`.
Run `csu_seed help` for all options.

### Building descriptions and photos

Edit `frontend/js/data/buildingInfo.js`. Only three freely licensed photos of the Ampayon campus exist on
Wikimedia Commons (Hinang Hall, Hiraya Hall, Kinaadman Hall); they are loaded from Commons and credited in
the app. For the other buildings add your own photos to `frontend/images/buildings/` and point `image` at them.

### Google sign-in (optional)

Without this, username/password login still works and the Google button is hidden.

1. Open <https://console.cloud.google.com/>, create a project, then **APIs & Services > OAuth consent screen** and fill in the app name and your email.
2. **Credentials > Create credentials > OAuth client ID > Web application**.
3. Under **Authorized JavaScript origins** add `http://localhost:8080` (and your `https://` address if you host it).
4. Copy the client ID (ends in `.apps.googleusercontent.com`) and start the server with it:

```bash
export CSU_GOOGLE_CLIENT_ID="1234-abcd.apps.googleusercontent.com"
./build/backend/CSU_Minimap_Server
```

Google only allows sign-in from `localhost` or an `https://` address. The server needs OpenSSL
(`pkg install openssl` on Termux) and internet access, because it asks Google to check each token.

## Technology

The project currently uses:

* **C++** — Core application and server (API, SQLite, pathfinding, chat)
* **HTML** — Web structure
* **CSS** — Interface styling
* **JavaScript** — Client-side interaction
* **CMake** — Build system

## Project Status

> **Early Development**

CSUniMap is currently being developed as a student group project. The project's structure and planned features may change throughout development as the team evaluates requirements, technical feasibility, and available development time.

## Future Direction

Future development will focus on improving the accuracy and usability of the campus map while gradually introducing additional functionality that can help users navigate and interact with campus locations.

**CSUniMap**
*Caraga State University – Main Campus*

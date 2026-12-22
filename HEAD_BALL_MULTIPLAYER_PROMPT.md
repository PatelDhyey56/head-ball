# Build a real-time multiplayer Head Ball game

Act as a senior multiplayer game engineer. Build a complete, playable 2D 1v1 Head Ball-style football game in this repository. Implement the frontend, backend, authoritative physics, networking, room codes, and tests. Do not stop at a plan or use mock multiplayer. Use original simple artwork and no copyrighted game assets.

## Stack and architecture
- TypeScript monorepo with npm workspaces, React + Vite, Phaser 3, Node.js, Colyseus and Rapier 2D. Use compatible stable package versions and document them. Use a supported Node.js LTS version.
- Separate `client`, `server`, and `shared` packages. Share protocol types and simulation constants. Keep gameplay independent of rendering and transport.
- Use Colyseus WebSocket rooms for the initial version. Keep a transport adapter boundary for future alternatives; do not implement a custom UDP protocol now.
- Server is authoritative: clients send inputs only, never authoritative positions, velocities, goals or scores. Run physics in server memory, not in a database. No Redis or PostgreSQL required for MVP.

## User experience
- Home screen: player nickname, Create Room, Join Room and instructions.
- Create Room generates a unique, unpredictable six-character alphanumeric code (exclude confusing characters). Display code and copy button. Resolve collisions and reject invalid codes. Join Room accepts a code and joins the corresponding waiting room.
- Lobby shows both players, ready status and a countdown. Exactly two players per room. Start when both are ready; reject full, expired or already-started rooms with clear messages.
- Side-view football pitch with ground, two goals, two original cartoon big-head characters and a ball. Render using Phaser shapes or original local assets; responsive canvas with score and timer.
- Controls: A/D or arrows to move, W/Space to jump, K to kick; provide touch controls for mobile. Support simultaneous movement and jumping, and clear held inputs on blur/disconnect.
- Match: 90 seconds, first show a 3-second countdown, score when the ball fully crosses the goal line within the goal opening, reset positions after a short goal pause, prevent duplicate scoring, end on time, show winner or draw and offer rematch if both agree.
- Handle disconnect, reconnect within a configurable grace period, forfeit after timeout, leaving rooms, and cleanup of abandoned rooms. Preserve player identity on reconnect using the framework's supported mechanism. Never expose reconnect credentials to other players.

## Physics and simulation
- Use a fixed 60 Hz physics timestep with a monotonic clock and bounded catch-up. Broadcast snapshots at 20 Hz independently of rendering; make rates configurable. Measure tick duration and dropped catch-up work.
- Use a separate Rapier world per match: gravity, ground and wall colliders, ball rigid body with restitution, player colliders, goal boundaries and goal sensors. Configure collision groups, friction, damping, mass and reasonable speed limits. Handle fast balls with continuous collision detection where appropriate.
- Implement movement with bounded acceleration and maximum speed, grounded jumping, no unlimited air jumps, kick range, direction, impulse and cooldown. Make controls and ball feel tunable through constants. Prevent players leaving the pitch and spawning inside objects.
- Process inputs on simulation ticks. Validate input shape, bound values and rate, track sequence numbers, ignore stale/duplicate inputs and stop movement if input expires. One-shot jump/kick actions must not repeat accidentally.
- Generate server-side events such as BALL_KICKED, GOAL_SCORED, MATCH_STARTED and MATCH_ENDED with unique IDs and tick numbers. Emit reliable events; maintain score and match phase in authoritative state so reconnecting clients recover even if an event was missed. Goal detection must check crossing and match phase, not trust a client event.

## Synchronization
- Send input messages with sequence numbers and control state; snapshots include server tick, acknowledged input sequence per player, positions, velocities, ball state, score, timer and phase.
- Implement local player prediction using shared movement logic where practical, reconciliation from acknowledged inputs and replay of unacknowledged inputs. Bound the input history. Do not assume separate physics worlds are perfectly deterministic.
- Buffer and interpolate remote player and ball snapshots, with bounded extrapolation and correction on discontinuities. Handle out-of-order snapshots and reset buffers on goals, respawns and reconnects. Server remains authoritative for ball interactions and score.
- Render at display refresh rate independently of simulation. Add a debug overlay for RTT, server tick, snapshot age, FPS and reconciliation error. Avoid duplicate sounds or animations when replaying inputs or receiving duplicate events.
- Include a development-only network impairment simulator for latency, jitter and dropped snapshots to verify behavior. Do not depend on it for production gameplay.

## Deliverables
- Working source code, package scripts, shared types, configuration, original visual assets or procedural graphics, `.env.example`, `.gitignore`, Dockerfile and Docker Compose if useful.
- README with prerequisites, exact install/run commands, local and LAN play instructions, production deployment and WebSocket proxy notes. Explain how to open two browser tabs or two devices, create a room and join using the code. Document that localhost on a phone refers to the phone, and configure the server URL for LAN access.
- Unit tests for movement, jump, kick cooldown, scoring, timer and room code validation; integration tests with two clients for room creation/join, full room rejection, input propagation, scoring, disconnect/reconnect and match end.
- Provide a simple load-test script for multiple independent rooms and report actual measurements only if run. Log errors and room lifecycle; avoid per-tick log spam.

## Implementation workflow
1. Inspect the existing repository before editing; preserve unrelated code. If empty, scaffold the project.
2. Implement shared protocol and simulation, then authoritative server, then playable client and room UI.
3. Install dependencies, run type checking, tests and builds; fix failures. If execution is unavailable, state exactly what was not verified.
4. Verify two clients can play the same match and see consistent score and ball movement. Do not claim a test passed unless it was executed.
5. Finish with a concise summary of files, commands, test results and known limitations. Prioritize a working end-to-end game over unnecessary infrastructure or placeholders.

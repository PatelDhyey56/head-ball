Head Ball Multiplayer: Networking and Event Workflow
1. Goal
Build a responsive 1v1 Head Ball style game with room-code joining, authoritative server physics, and consistent results for both players under normal conditions, low client FPS and high or unstable ping. The server decides movement, collisions, goals, timers and the winner. Client rendering speed never determines game speed.
2. Architecture
- Node.js + TypeScript room server, Socket.IO for room lifecycle and real-time messages; a deterministic or fixed-step 2D physics simulation per room.
- Each room owns one simulation, two player IDs, a room code, current tick, input queues, recent state history and match status. Keep simulation on one owner; route room traffic to that owner if scaling across processes.
- Server runs at 30 ticks/s (one step every 33.33 ms). Send snapshots at 15–30 Hz. Clients render independently at their available FPS. Start with a single server process and measure before scaling.
- Room flow: create room → generate code → join → ready → countdown → playing → goal/reset → finished. Expire abandoned rooms; validate room membership on every input.
3. Timing and input
Client sends input state (left/right/jump/kick), sequence number and estimated server tick. Server sends its current tick in snapshots. Use periodic ping/echo to estimate RTT and clock offset; RTT/2 is only an approximation of one-way delay. Do not trust client timestamps or claimed positions.

Example input: { "roomId":"ABCD", "seq":42, "clientTick":120, "buttons": {"right":true,"jump":false,"kick":true} }.

On receipt, validate identity, rate, sequence and allowed input; map to a server tick using maintained clock estimates and clamp to a bounded window. Queue input by tick; deduplicate and acknowledge the last processed sequence. Send input changes promptly and periodically refresh held buttons. Treat jump/kick as edge events with unique sequence IDs so retries cannot trigger twice. If no new input arrives, hold movement briefly, then neutralize it; never repeat one-shot actions.
4. Server tick workflow
1. At each fixed step, collect eligible inputs for both players.
2. Apply movement and action rules using the same tick for both players.
3. Advance physics, resolve player/ball/ground/wall collisions and validate goals.
4. Save state and processed input sequence numbers in a bounded history ring.
5. Broadcast authoritative snapshots on the configured snapshot cadence.
6. Track tick duration and backlog. Use a monotonic clock and accumulator; cap catch-up work and flag overloaded rooms rather than allowing unbounded lag.
Example: at tick 120 both players kick. Evaluate both actions against the same simulation state, then resolve contact using a documented deterministic rule. Do not award priority simply because one packet arrived first. A server cannot know future inputs, so late input needs an explicit policy.
5. Ping, late events and fairness
Normal mode: use a small configurable input buffer, e.g. 1–2 ticks, to absorb jitter. A high-ping player still receives no automatic priority. Example: A has 100 ms RTT (~50 ms one way); B has 300 ms RTT (~150 ms one way). B's input may arrive about 100 ms later even if generated at the same real time.

For late inputs, optionally use bounded rollback: retain e.g. 250 ms of full simulation state and input history; if a validated input maps to an eligible past tick, restore the state before it, insert the input, and replay to the present. Include ball, players, timers, collision state and RNG in history. Replay both players' inputs; send corrected snapshots. Delay irreversible outcomes until outside the rollback window or use provisional events with IDs and explicit corrections. Never duplicate rewards or goals on replay. Limit rollback frequency and total work; reject inputs outside the window or apply only safe current held-state changes. Do not rewind indefinitely for high ping. This is a trade-off: buffering adds delay, rollback can cause corrections, and very high ping cannot be made equivalent to low ping.
6. Client prediction and reconciliation
- Immediately simulate local movement on input, without waiting for the server. Keep unacknowledged inputs.
- On snapshot, compare the authoritative local state at the acknowledged input/tick, restore it, replay pending inputs and correct the visual position smoothly for small errors. Snap for large errors, goals or resets.
- Interpolate remote players and the ball between buffered snapshots, e.g. start with 100–150 ms of interpolation delay and tune for jitter. Ball prediction can be approximate; server collision results always win. Avoid long extrapolation.
- Separate rendering from simulation. Use fixed time steps for local prediction and render interpolation; never use frame count as elapsed time. Clamp large elapsed times after tab suspension. At 15 FPS, render fewer frames but continue sending inputs and consuming snapshots on a time-based schedule; server remains at 30 ticks/s. Reduce graphics effects and resolution if needed. A blocked main thread can still delay input, so do not promise perfect responsiveness.
7. Network degradation and reconnect
Track RTT, jitter, loss, snapshot age and FPS separately. For unstable links, adjust interpolation buffer within bounds, avoid flooding, and show a connection indicator. Drop obsolete snapshots; keep important match events reliable and idempotent. Socket.IO is ordered and reliable over its transport, so queued stale messages can cause head-of-line delay; use volatile snapshots where appropriate and do not replay a backlog of stale movement inputs. Reliable match events carry event IDs and state versions.

On disconnect, neutralize inputs after a short timeout, retain the room for a configurable grace period (e.g. 15 seconds), and allow authenticated reconnect with a fresh full snapshot. Resume from the current server tick; discard stale predicted inputs. Define pause, forfeit and draw rules before release. Never let a disconnected client decide the result.
8. Messages
Message	Direction	Purpose
room:create / room:join	Client → server	Create or join using code
match:ready	Client → server	Ready status
match:start	Server → client	Start tick and rules
input	Client → server	Sequenced input and estimated tick
snapshot	Server → client	Tick, state, acknowledged sequences, version
ping / pong	Both	RTT and clock estimation
match:event	Server → client	Goal, reset, result with unique event ID
match:resync	Both	Full authoritative state after reconnect or mismatch
9. Suggested implementation phases
1. Build fixed-step authoritative room physics and code joining; verify both clients see the same goals.
2. Add snapshot interpolation, local prediction and reconciliation; test normal 30/60 FPS.
3. Add low-FPS handling, ping estimation, bounded input buffering and reconnect.
4. Add bounded rollback only after measuring latency and confirming physics replay is reproducible; otherwise use a simpler late-input policy and tune buffer.
5. Load test multiple rooms; monitor tick duration, queue depth, RTT, correction distance and rollback cost. Keep CPU headroom and distribute rooms across workers by room ID.
10. Acceptance tests
Test both players at 60, 30 and 15 FPS; RTT 30, 100, 300 and 500 ms; asymmetric delay, jitter, packet loss, temporary disconnect and tab backgrounding. Test simultaneous kicks, goal-line collisions, duplicate inputs, out-of-order inputs, reconnect during a goal, and rollback across a reset. Verify one final result, no duplicate rewards, bounded memory and replay work, no client-authoritative goals, and no simulation speed changes with FPS. Record input-to-visible response, correction frequency, server tick overruns and reconnect success. Set target thresholds from playtests rather than assuming high latency can be eliminated.
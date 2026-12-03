"use strict";
/* Match Table — prototype v0 client.
 *
 * Renders the synced Colyseus state as a simple Three.js scene (round
 * table, capsule avatars with name labels, face-down card fans showing
 * hand counts, a center discard pile) plus a 2D overlay for the local
 * player's own hand, table talk, and controls.
 *
 * The client NEVER decides game rules — it only renders state and sends
 * intents ("play" / "draw" / "chat" / "newRound"). The server validates.
 *
 * === WebXR (v1 step: presence only) ==================================
 * The camera lives in a rig group (cameraRig). On the desktop the rig
 * sits at the origin with no rotation, so the camera behaves exactly as
 * it did in v0. The "Enter VR" button appears only when navigator.xr
 * reports immersive-vr support; it requests a session with optional
 * local-floor + hand-tracking and hands it to renderer.xr. On
 * sessionstart the rig moves to the local player's seat, so entering
 * VR puts you AT the table, facing the center. Playing cards from
 * inside the headset is deliberately NOT part of this step — your hand
 * is still the 2D overlay. Colyseus sync is transport-only, unchanged.
 * =====================================================================
 */

const COLOR_HEX = { R: 0xc0392b, B: 0x2471a3, G: 0x1e8449, Y: 0xb7950b };
const COLOR_NAME = { R: "red", B: "blue", G: "green", Y: "yellow" };
const SEAT_COLORS = [0xe67e22, 0x9b59b6, 0x1abc9c, 0xe91e63];

let room = null;
let myHand = [];
let pendingWildIndex = null;

// ---------- Three.js scene ----------
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x101418);
const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight, 0.1, 100);
camera.position.set(0, 2.4, 4.2);
camera.lookAt(0, 0.5, 0);
// VR camera rig. While the rig is at the origin with no rotation (all
// desktop use), the camera's world transform is exactly what it was
// before the rig existed. In an XR session, three.js composes the eye
// poses from the camera's parent transform, so moving the rig is how
// we seat the player at the table in VR (see placeRigAtMySeat).
const cameraRig = new THREE.Group();
cameraRig.add(camera);
scene.add(cameraRig);
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.xr.enabled = true;
renderer.xr.setReferenceSpaceType("local-floor");
renderer.setSize(innerWidth, innerHeight);
document.getElementById("scene").appendChild(renderer.domElement);
addEventListener("resize", () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});
scene.add(new THREE.AmbientLight(0xffffff, 0.55));
const sun = new THREE.DirectionalLight(0xffffff, 0.75);
sun.position.set(3, 6, 2);
scene.add(sun);

// Floor + table
const floor = new THREE.Mesh(
  new THREE.CircleGeometry(9, 40),
  new THREE.MeshStandardMaterial({ color: 0x1a2129, roughness: 1 })
);
floor.rotation.x = -Math.PI / 2;
scene.add(floor);
const pedestal = new THREE.Mesh(
  new THREE.CylinderGeometry(0.35, 0.5, 0.55, 24),
  new THREE.MeshStandardMaterial({ color: 0x3a2c20, roughness: 0.9 })
);
pedestal.position.y = 0.275;
scene.add(pedestal);
const tableTop = new THREE.Mesh(
  new THREE.CylinderGeometry(1.65, 1.65, 0.1, 48),
  new THREE.MeshStandardMaterial({ color: 0x14532d, roughness: 0.85 })
);
tableTop.position.y = 0.58;
scene.add(tableTop);
const TABLE_Y = 0.63;

// Discard pile (canvas texture redrawn when the top card changes)
const discardCanvas = document.createElement("canvas");
discardCanvas.width = 220;
discardCanvas.height = 300;
const discardTex = new THREE.CanvasTexture(discardCanvas);
const discardMesh = new THREE.Mesh(
  new THREE.PlaneGeometry(0.66, 0.9),
  new THREE.MeshBasicMaterial({ map: discardTex })
);
discardMesh.rotation.x = -Math.PI / 2;
discardMesh.rotation.z = 0.25;
discardMesh.position.y = TABLE_Y + 0.01;
scene.add(discardMesh);
// Current-color indicator disc next to the pile
const colorDisc = new THREE.Mesh(
  new THREE.CylinderGeometry(0.16, 0.16, 0.03, 24),
  new THREE.MeshStandardMaterial({ color: 0x555555 })
);
colorDisc.position.set(0.95, TABLE_Y + 0.01, 0.35);
scene.add(colorDisc);

// Shared fan-card geometry/material (rebuilt every state change)
const fanGeo = new THREE.BoxGeometry(0.34, 0.025, 0.5);
const fanMat = new THREE.MeshStandardMaterial({ color: 0x2c3e50, roughness: 0.6 });
const fansGroup = new THREE.Group();
scene.add(fansGroup);

const avatarsGroup = new THREE.Group();
scene.add(avatarsGroup);
let avatarSignature = "";
let cameraSeat = -1;

function seatAngle(seat) {
  return seat * (Math.PI / 2);
}
function seatPos(seat, radius) {
  const a = seatAngle(seat);
  return new THREE.Vector3(Math.sin(a) * radius, 0, Math.cos(a) * radius);
}

function makeNameSprite(name) {
  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 64;
  const g = c.getContext("2d");
  g.font = "bold 34px system-ui, sans-serif";
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.lineWidth = 7;
  g.strokeStyle = "rgba(0,0,0,0.85)";
  g.strokeText(name, 128, 32);
  g.fillStyle = "#ffffff";
  g.fillText(name, 128, 32);
  const tex = new THREE.CanvasTexture(c);
  const sprite = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: tex, transparent: true })
  );
  sprite.scale.set(1.5, 0.375, 1);
  return sprite;
}

function rebuildAvatars(state) {
  const entries = [];
  state.players.forEach((p, id) => entries.push(`${id}:${p.seat}:${p.name}`));
  const sig = entries.sort().join("|");
  if (sig === avatarSignature) return;
  avatarSignature = sig;
  while (avatarsGroup.children.length) avatarsGroup.remove(avatarsGroup.children[0]);

  state.players.forEach((p, id) => {
    const group = new THREE.Group();
    const pos = seatPos(p.seat, 2.45);
    group.position.copy(pos);
    const bodyMat = new THREE.MeshStandardMaterial({
      color: SEAT_COLORS[p.seat % SEAT_COLORS.length],
      roughness: 0.55,
    });
    const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.27, 0.5, 6, 14), bodyMat);
    body.position.y = 0.95;
    group.add(body);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.21, 20, 16), bodyMat);
    head.position.y = 1.58;
    group.add(head);
    const visor = new THREE.Mesh(
      new THREE.BoxGeometry(0.26, 0.09, 0.05),
      new THREE.MeshStandardMaterial({ color: 0x111111 })
    );
    visor.position.set(0, 1.6, 0.19);
    group.add(visor);
    const label = makeNameSprite(p.name + (id === room.sessionId ? " (you)" : ""));
    label.position.y = 2.05;
    group.add(label);
    group.lookAt(0, 0, 0);
    avatarsGroup.add(group);
  });
}

function rebuildFans(state) {
  while (fansGroup.children.length) fansGroup.remove(fansGroup.children[0]);
  state.players.forEach((p, id) => {
    if (id === room.sessionId) return; // local hand is the 2D overlay
    const dir = seatPos(p.seat, 1).normalize();
    const tangent = new THREE.Vector3(-dir.z, 0, dir.x);
    for (let i = 0; i < p.handCount; i++) {
      const card = new THREE.Mesh(fanGeo, fanMat);
      const along = dir.clone().multiplyScalar(1.82);
      const spread = tangent.clone().multiplyScalar((i - (p.handCount - 1) / 2) * 0.17);
      card.position.copy(along).add(spread);
      card.position.y = TABLE_Y + 0.015;
      card.rotation.y = seatAngle(p.seat);
      fansGroup.add(card);
    }
  });
}

function drawDiscard(state) {
  const g = discardCanvas.getContext("2d");
  const top = state.discardTop;
  g.clearRect(0, 0, 220, 300);
  g.fillStyle = "#ecf0f1";
  g.fillRect(0, 0, 220, 300);
  if (!top) {
    g.fillStyle = "#7f8c8d";
    g.font = "bold 26px system-ui";
    g.textAlign = "center";
    g.fillText("no cards", 110, 150);
  } else if (top === "W") {
    const grad = g.createLinearGradient(0, 0, 220, 300);
    grad.addColorStop(0, "#c0392b");
    grad.addColorStop(0.35, "#b7950b");
    grad.addColorStop(0.65, "#1e8449");
    grad.addColorStop(1, "#2471a3");
    g.fillStyle = grad;
    g.fillRect(10, 10, 200, 280);
    g.fillStyle = "#fff";
    g.font = "bold 44px system-ui";
    g.textAlign = "center";
    g.fillText("WILD", 110, 160);
  } else {
    g.fillStyle = "#" + COLOR_HEX[top[0]].toString(16).padStart(6, "0");
    g.fillRect(10, 10, 200, 280);
    g.fillStyle = "#fff";
    g.font = "bold 110px system-ui";
    g.textAlign = "center";
    g.fillText(top.slice(1), 110, 175);
    g.font = "bold 30px system-ui";
    g.textAlign = "left";
    g.fillText(top.slice(1), 24, 48);
    g.textAlign = "right";
    g.fillText(top.slice(1), 196, 268);
  }
  discardTex.needsUpdate = true;
  if (state.currentColor && COLOR_HEX[state.currentColor]) {
    colorDisc.material.color.setHex(COLOR_HEX[state.currentColor]);
  }
}

// setAnimationLoop (not requestAnimationFrame) is required for XR:
// while presenting, three routes the callback to the session's frame
// loop. On the desktop it behaves like a plain rAF loop.
renderer.setAnimationLoop(() => {
  renderer.render(scene, camera);
});

// Desktop camera: sit behind my own seat (called once the seat is
// known, and again when an XR session ends — three overwrites the
// camera's local transform with the headset pose while presenting).
function positionDesktopCamera() {
  if (cameraSeat < 0) return;
  const p = seatPos(cameraSeat, 3.9);
  camera.position.set(p.x, 2.35, p.z);
  camera.lookAt(0, 0.45, 0);
}

// VR seating: put the rig at the local player's seat, at the table
// edge (just inside the avatar ring, so you are not inside your own
// avatar), rotated to face the table center. Eye height: with a
// local-floor reference space the headset pose already carries the
// player's real height above the floor (seated ≈ 1.2 m), so the rig
// stays on the floor; without it, the pose starts at y = 0 wherever
// the headset happens to be, so lift the rig to seated eye height.
function placeRigAtMySeat() {
  const seat = cameraSeat >= 0 ? cameraSeat : 0;
  const p = seatPos(seat, 2.15);
  const session = renderer.xr.getSession();
  const hasFloor =
    !!session &&
    !!session.enabledFeatures &&
    session.enabledFeatures.includes("local-floor");
  cameraRig.position.set(p.x, hasFloor ? 0 : 1.2, p.z);
  cameraRig.rotation.set(0, seatAngle(seat), 0);
}

// ---------- DOM / HUD ----------
const $ = (id) => document.getElementById(id);
const turnBanner = $("turnBanner");
const winnerBanner = $("winnerBanner");
const newRoundBtn = $("newRoundBtn");
const handEl = $("hand");
const drawBtn = $("drawBtn");
const talkLog = $("talkLog");
const scoreRows = $("scoreRows");
const noticeEl = $("notice");
let noticeTimer = null;

function notice(text) {
  noticeEl.textContent = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => (noticeEl.textContent = ""), 2600);
}

function renderHand() {
  const myTurn = room && room.state.currentPlayerId === room.sessionId && room.state.phase === "playing";
  handEl.innerHTML = "";
  myHand.forEach((code, i) => {
    const d = document.createElement("div");
    d.className = "card " + code[0] + (myTurn ? "" : " disabled");
    d.textContent = code === "W" ? "WILD" : code.slice(1);
    d.title = code === "W" ? "Wild" : `${COLOR_NAME[code[0]]} ${code.slice(1)}`;
    d.onclick = () => onCardClick(i, code);
    handEl.appendChild(d);
  });
  drawBtn.className = myTurn ? "mine" : "";
}

function onCardClick(index, code) {
  if (!room || room.state.currentPlayerId !== room.sessionId) {
    notice("Not your turn yet.");
    return;
  }
  if (code === "W") {
    pendingWildIndex = index;
    $("colorPicker").style.display = "flex";
  } else {
    room.send("play", { index });
  }
}

document.querySelectorAll("#colorPicker button").forEach((btn) => {
  btn.onclick = () => {
    if (pendingWildIndex !== null) {
      room.send("play", { index: pendingWildIndex, chosenColor: btn.dataset.color });
      pendingWildIndex = null;
    }
    $("colorPicker").style.display = "none";
  };
});

drawBtn.onclick = () => {
  if (room && room.state.currentPlayerId === room.sessionId) room.send("draw");
  else notice("Not your turn yet.");
};
newRoundBtn.onclick = () => room && room.send("newRound");

function sendTalk() {
  const input = $("talkInput");
  const text = input.value.trim();
  if (text && room) {
    room.send("chat", { text });
    input.value = "";
  }
}
$("talkSend").onclick = sendTalk;
$("talkInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") sendTalk();
});

function renderState(state) {
  rebuildAvatars(state);
  rebuildFans(state);
  drawDiscard(state);
  renderHand();

  // Camera: sit behind my own seat once I know it. While presenting
  // in VR, seat the rig instead of moving the desktop camera.
  const me = state.players.get(room.sessionId);
  if (me && cameraSeat !== me.seat) {
    cameraSeat = me.seat;
    if (renderer.xr.isPresenting) placeRigAtMySeat();
    else positionDesktopCamera();
  }

  // Scoreboard
  const rows = [];
  state.players.forEach((p, id) => rows.push({ p, id }));
  rows.sort((a, b) => a.p.seat - b.p.seat);
  scoreRows.innerHTML = rows
    .map(
      ({ p, id }) =>
        `<div class="row ${state.currentPlayerId === id ? "turn" : ""}">
           <span>${p.name}${id === room.sessionId ? " (you)" : ""}</span>
           <span>${p.handCount} cards · ${p.score} pts</span>
         </div>`
    )
    .join("");

  // Table talk
  const lines = [];
  state.tableTalk.forEach((t) => lines.push(t));
  talkLog.innerHTML = lines.map((t) => `<div>${t.replace(/</g, "&lt;")}</div>`).join("");
  talkLog.scrollTop = talkLog.scrollHeight;

  // Banners
  if (state.phase === "playing") {
    const current = state.players.get(state.currentPlayerId);
    if (state.currentPlayerId === room.sessionId) {
      turnBanner.textContent = "Your turn — match the color or number, or draw";
      turnBanner.className = "panel mine";
    } else {
      turnBanner.textContent = current ? `${current.name}'s turn…` : "…";
      turnBanner.className = "panel";
    }
    winnerBanner.style.display = "none";
    newRoundBtn.style.display = "none";
  } else if (state.phase === "roundOver") {
    turnBanner.textContent = "Round over";
    turnBanner.className = "panel";
    winnerBanner.textContent = `🏆 ${state.winnerName} wins the round!`;
    winnerBanner.style.display = "block";
    newRoundBtn.style.display = "block";
  } else {
    turnBanner.textContent = `Waiting for players… (${state.players.size}/4) — share this page's address to invite`;
    turnBanner.className = "panel";
    winnerBanner.style.display = "none";
    newRoundBtn.style.display = state.players.size >= 2 ? "block" : "none";
  }
}

// ---------- Join ----------
$("joinBtn").onclick = async () => {
  const name = $("nameInput").value.trim() || "Player";
  const endpoint =
    (location.protocol === "https:" ? "wss://" : "ws://") + location.host;
  try {
    const client = new Colyseus.Client(endpoint);
    room = await client.joinOrCreate("table", { name });
  } catch (e) {
    $("joinError").textContent = "Could not join the table: " + (e.message || e);
    return;
  }
  $("joinScreen").style.display = "none";
  $("hud").style.display = "block";

  room.onMessage("yourHand", (msg) => {
    myHand = msg.cards || [];
    renderHand();
  });
  room.onMessage("rejected", (msg) => notice(msg.reason || "That play isn't allowed."));
  room.send("syncHand"); // recover the dealt hand (see TableRoom "syncHand")
  room.onStateChange((state) => renderState(state));
  room.onLeave(() => {
    turnBanner.textContent = "Disconnected from the table. Refresh to rejoin.";
  });
  renderState(room.state);
};
$("nameInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("joinBtn").click();
});

// ---------- VR (WebXR) ----------
// Presence only: entering VR seats you at the table. There is no
// locomotion and no in-VR card play in this step.
const vrBtn = $("vrBtn");
if ("xr" in navigator) {
  navigator.xr
    .isSessionSupported("immersive-vr")
    .then((supported) => {
      if (supported) vrBtn.style.display = "block";
    })
    .catch(() => {});
}
renderer.xr.addEventListener("sessionstart", () => placeRigAtMySeat());
vrBtn.onclick = async () => {
  try {
    const session = await navigator.xr.requestSession("immersive-vr", {
      // Both optional: a headset without floor tracking or hand
      // tracking still enters, just with the fallbacks in
      // placeRigAtMySeat.
      optionalFeatures: ["local-floor", "hand-tracking"],
    });
    session.addEventListener("end", () => {
      // Back to desktop: rig home, and rebuild the desktop camera —
      // three overwrote its local transform with the headset pose
      // while presenting, so it has to be re-applied here.
      cameraRig.position.set(0, 0, 0);
      cameraRig.rotation.set(0, 0, 0);
      if (cameraSeat >= 0) positionDesktopCamera();
      else {
        camera.position.set(0, 2.4, 4.2);
        camera.lookAt(0, 0.5, 0);
      }
    });
    await renderer.xr.setSession(session);
  } catch (e) {
    notice("Could not start VR: " + (e.message || e));
  }
};

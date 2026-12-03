"use strict";
/**
 * Match Table — prototype v0 server.
 * One Node process serves BOTH:
 *   - the static client (public/) plus pinned vendor builds of three.js
 *     and colyseus.js from node_modules (no CDN dependency), and
 *   - the Colyseus game server (authoritative rooms + state sync).
 *
 * Run:  npm install && npm start     (listens on PORT, default 2567)
 */
const http = require("http");
const path = require("path");
const express = require("express");
const cors = require("cors");
const { Server } = require("colyseus");
const { TableRoom } = require("./src/TableRoom");

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 2567;

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// Pinned vendor files served from node_modules so the client works offline.
app.get("/vendor/three.min.js", (req, res) =>
  res.sendFile(path.join(__dirname, "node_modules", "three", "build", "three.min.js"))
);
app.get("/vendor/colyseus.js", (req, res) =>
  res.sendFile(path.join(__dirname, "node_modules", "colyseus.js", "dist", "colyseus.js"))
);

const httpServer = http.createServer(app);
const gameServer = new Server({ server: httpServer });
gameServer.define("table", TableRoom);

httpServer.listen(PORT, () => {
  console.log(`Match Table v0 listening on http://localhost:${PORT}`);
  console.log(`Friends on the same network: http://<this-machine-LAN-IP>:${PORT}`);
});

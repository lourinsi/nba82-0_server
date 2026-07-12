"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const frontendRoot = path.resolve(__dirname, "../../../nba_82-0");

test("frontend keeps conditional polling, canonical results, and fast-forward bid suppression", () => {
  const gamePage = fs.readFileSync(
    path.join(frontendRoot, "app/mystery-draft/multiplayer/[code]/page.tsx"),
    "utf8",
  );
  const resultsPage = fs.readFileSync(
    path.join(frontendRoot, "app/mystery-draft/multiplayer/[code]/results/page.tsx"),
    "utf8",
  );
  const canonicalPage = fs.readFileSync(
    path.join(frontendRoot, "app/mystery-draft/[code]/results/page.tsx"),
    "utf8",
  );

  assert.match(gamePage, /knownStateVersion:/);
  assert.match(gamePage, /\/mystery-draft\/\$\{encodeURIComponent\(code\)\}\/results/);
  assert.match(gamePage, /gameState\.fastForward\.active \? \(/);
  assert.match(gamePage, /MultiplayerFastForwardPanel/);
  assert.doesNotMatch(resultsPage, /setInterval/);
  assert.match(canonicalPage, /multiplayer\/\[code\]\/results\/page/);
});

/**
 * RP Queue — Encounter Turn Tracker
 * A shared "who's up next" panel for RP-heavy sessions with large groups.
 *
 * Design:
 *  - A single world-scoped setting ("state") holds the roster + current round.
 *  - Only the active GM (game.users.activeGM) ever writes that setting, so we
 *    never depend on players having permission to modify world settings.
 *    Every mutating action (including the GM's own button clicks) goes
 *    through requestAction(), which either applies locally (if this client
 *    IS the active GM) or emits a socket message asking the active GM to
 *    apply it. This keeps the logic identical for GM and players and avoids
 *    double-application if multiple GM-role users are connected.
 *  - All connected clients re-render automatically whenever the setting
 *    changes, via the setting's onChange callback (Foundry core broadcasts
 *    world setting changes to every connected client already).
 */

const MODULE_ID = "rp-queue";
const SOCKET_NAME = `module.${MODULE_ID}`;
const SEAT_COLORS = ["#e74c3c", "#3498db", "#2ecc71", "#f1c40f", "#9b59b6", "#1abc9c", "#e67e22", "#95a5a6"];

/* ------------------------------------------ */
/*  State shape + defaults                     */
/* ------------------------------------------ */

function defaultState() {
  return {
    roster: [], // [{ id, name, userId, actorId, img, color }]
    round: {
      active: false,
      currentId: null,
      raised: [], // seat ids with a raised hand, in raise order
      held: [], // seat ids currently "on hold"
      done: [] // seat ids that have finished their turn this round
    }
  };
}

function getState() {
  const state = game.settings.get(MODULE_ID, "state");
  // Guard against a corrupt/missing state (e.g. very first run).
  if (!state || !Array.isArray(state.roster) || !state.round) return defaultState();
  return state;
}

async function setState(state) {
  await game.settings.set(MODULE_ID, "state", state);
}

function nextSeatColor(state) {
  const used = new Set(state.roster.map((s) => s.color));
  return SEAT_COLORS.find((c) => !used.has(c)) ?? SEAT_COLORS[state.roster.length % SEAT_COLORS.length];
}

function getSeat(state, id) {
  return state.roster.find((s) => s.id === id) ?? null;
}

/* ------------------------------------------ */
/*  Round logic (pure functions on a draft)    */
/* ------------------------------------------ */

/** Advance round.currentId to the next eligible seat, or end the round. */
function advanceQueue(state) {
  const { roster, round } = state;
  const eligible = (excludeHeld) =>
    roster.filter(
      (s) => !round.done.includes(s.id) && (!excludeHeld || !round.held.includes(s.id))
    );

  let pool = eligible(true);
  let next = pool.find((s) => round.raised.includes(s.id)) ?? pool[0] ?? null;

  // Nobody left except folks on hold — release the holds and try again.
  if (!next && round.held.length) {
    round.held = [];
    pool = eligible(false);
    next = pool.find((s) => round.raised.includes(s.id)) ?? pool[0] ?? null;
  }

  if (next) {
    round.currentId = next.id;
    round.raised = round.raised.filter((id) => id !== next.id);
  } else {
    round.currentId = null;
    round.active = false;
  }
}

/** Resolve whoever is currently active, with a given outcome, then advance. */
function completeCurrent(state, outcome) {
  const { round } = state;
  if (round.currentId) {
    if (outcome === "hold") round.held.push(round.currentId);
    else round.done.push(round.currentId); // "done" or "skip"
  }
  round.currentId = null;
  advanceQueue(state);
}

/* ------------------------------------------ */
/*  Action application (GM-side only)          */
/* ------------------------------------------ */

async function applyAction(action, payload, requestingUserId) {
  const requester = game.users.get(requestingUserId);
  const requesterIsGM = !!requester?.isGM;
  const state = foundry.utils.deepClone(getState());
  let previousCurrentId = state.round.currentId;
  let changed = true;

  switch (action) {
    case "addSeat": {
      if (!requesterIsGM) return;
      const { name, userId, actorId } = payload;
      if (!name?.trim()) return;
      state.roster.push({
        id: foundry.utils.randomID(),
        name: name.trim(),
        userId: userId || null,
        actorId: actorId || null,
        img: actorId ? (game.actors.get(actorId)?.img ?? null) : null,
        color: nextSeatColor(state)
      });
      break;
    }

    case "removeSeat": {
      if (!requesterIsGM) return;
      state.roster = state.roster.filter((s) => s.id !== payload.rosterId);
      for (const key of ["raised", "held", "done"]) {
        state.round[key] = state.round[key].filter((id) => id !== payload.rosterId);
      }
      if (state.round.currentId === payload.rosterId) {
        state.round.currentId = null;
        advanceQueue(state);
      }
      break;
    }

    case "moveSeat": {
      if (!requesterIsGM) return;
      const idx = state.roster.findIndex((s) => s.id === payload.rosterId);
      const swapWith = idx + payload.direction;
      if (idx < 0 || swapWith < 0 || swapWith >= state.roster.length) return;
      [state.roster[idx], state.roster[swapWith]] = [state.roster[swapWith], state.roster[idx]];
      break;
    }

    case "updateSeat": {
      if (!requesterIsGM) return;
      const seat = getSeat(state, payload.rosterId);
      if (!seat) return;
      if (payload.name?.trim()) seat.name = payload.name.trim();
      if ("userId" in payload) seat.userId = payload.userId || null;
      if ("actorId" in payload) {
        seat.actorId = payload.actorId || null;
        seat.img = seat.actorId ? (game.actors.get(seat.actorId)?.img ?? null) : null;
      }
      if (payload.color) seat.color = payload.color;
      break;
    }

    case "raiseHand":
    case "lowerHand": {
      const seat = getSeat(state, payload.rosterId);
      if (!seat) return;
      const owns = seat.userId === requestingUserId;
      if (!owns && !requesterIsGM) return;
      state.round.raised = state.round.raised.filter((id) => id !== payload.rosterId);
      if (action === "raiseHand" && seat.id !== state.round.currentId) {
        state.round.raised.push(payload.rosterId);
      }
      break;
    }

    case "startRound": {
      if (!requesterIsGM) return;
      state.round = { active: true, currentId: null, raised: state.round.raised, held: [], done: [] };
      advanceQueue(state);
      break;
    }

    case "nextTurn": {
      if (!requesterIsGM) return;
      if (!state.round.active) return;
      completeCurrent(state, "done");
      break;
    }

    case "holdCurrent": {
      if (!requesterIsGM) return;
      if (!state.round.currentId) return;
      completeCurrent(state, "hold");
      break;
    }

    case "skipSeat": {
      if (!requesterIsGM) return;
      if (payload.rosterId === state.round.currentId) {
        completeCurrent(state, "skip");
      } else {
        state.round.done.push(payload.rosterId);
        state.round.held = state.round.held.filter((id) => id !== payload.rosterId);
        state.round.raised = state.round.raised.filter((id) => id !== payload.rosterId);
      }
      break;
    }

    case "recallSeat": {
      // Bring a held or completed seat back into play without ending the round.
      if (!requesterIsGM) return;
      state.round.held = state.round.held.filter((id) => id !== payload.rosterId);
      state.round.done = state.round.done.filter((id) => id !== payload.rosterId);
      break;
    }

    case "setActive": {
      if (!requesterIsGM) return;
      if (!getSeat(state, payload.rosterId)) return;
      if (state.round.currentId && state.round.currentId !== payload.rosterId) {
        state.round.done.push(state.round.currentId);
      }
      state.round.currentId = payload.rosterId;
      state.round.active = true;
      state.round.done = state.round.done.filter((id) => id !== payload.rosterId);
      state.round.held = state.round.held.filter((id) => id !== payload.rosterId);
      state.round.raised = state.round.raised.filter((id) => id !== payload.rosterId);
      break;
    }

    case "endRound": {
      if (!requesterIsGM) return;
      state.round.active = false;
      state.round.currentId = null;
      break;
    }

    case "resetRound": {
      if (!requesterIsGM) return;
      state.round = { active: false, currentId: null, raised: [], held: [], done: [] };
      break;
    }

    default:
      changed = false;
  }

  if (!changed) return;
  await setState(state);

  // Chat announcement + sound cue when the active speaker changes.
  const newCurrentId = state.round.currentId;
  if (game.settings.get(MODULE_ID, "announceInChat") && newCurrentId && newCurrentId !== previousCurrentId) {
    const seat = getSeat(state, newCurrentId);
    if (seat) {
      ChatMessage.create({
        content: `<p><strong>${foundry.utils.escapeHTML(seat.name)}</strong> — it's your moment to RP.</p>`,
        whisper: seat.userId ? [seat.userId, ...game.users.filter((u) => u.isGM).map((u) => u.id)] : undefined,
        speaker: { alias: "RP Queue" }
      });
    }
  }
}

/* ------------------------------------------ */
/*  Networking                                 */
/* ------------------------------------------ */

async function requestAction(action, payload = {}) {
  const isActiveGM = game.users.activeGM?.id === game.user.id;
  if (isActiveGM) {
    await applyAction(action, payload, game.user.id);
  } else if (game.users.activeGM) {
    game.socket.emit(SOCKET_NAME, { action, payload, userId: game.user.id });
  } else {
    ui.notifications.warn("RP Queue: no GM is currently connected, so this can't be saved yet.");
  }
}

function registerSocketListener() {
  game.socket.on(SOCKET_NAME, ({ action, payload, userId } = {}) => {
    if (game.users.activeGM?.id === game.user.id) applyAction(action, payload, userId);
  });
}

/* ------------------------------------------ */
/*  Sound + "it's your turn" notice            */
/* ------------------------------------------ */

let lastKnownCurrentId = undefined;

function handleStateChanged(newState) {
  const mySeats = newState.roster.filter((s) => s.userId === game.user.id).map((s) => s.id);
  const becameMyTurn =
    newState.round.currentId &&
    newState.round.currentId !== lastKnownCurrentId &&
    mySeats.includes(newState.round.currentId);

  if (becameMyTurn) {
    if (game.settings.get(MODULE_ID, "playSound")) {
      foundry.audio.AudioHelper.play({ src: "sounds/notify.wav", volume: 0.5, autoplay: true, loop: false }, false);
    }
    ui.notifications.info("RP Queue: it's your turn!");
  }
  lastKnownCurrentId = newState.round.currentId;
  rpQueueApp?.render();
}

/* ------------------------------------------ */
/*  Main panel (ApplicationV2)                 */
/* ------------------------------------------ */

class RPQueueApp extends foundry.applications.api.HandlebarsApplicationMixin(foundry.applications.api.ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "rp-queue-app",
    tag: "div",
    window: {
      title: "RP Queue",
      icon: "fa-solid fa-hand",
      minimizable: true,
      resizable: true
    },
    position: { width: 340, height: "auto" },
    actions: {
      raiseHand: RPQueueApp.#onRaiseHand,
      lowerHand: RPQueueApp.#onLowerHand,
      startRound: RPQueueApp.#onStartRound,
      endRound: RPQueueApp.#onEndRound,
      resetRound: RPQueueApp.#onResetRound,
      nextTurn: RPQueueApp.#onNextTurn,
      holdCurrent: RPQueueApp.#onHoldCurrent,
      skipSeat: RPQueueApp.#onSkipSeat,
      recallSeat: RPQueueApp.#onRecallSeat,
      setActive: RPQueueApp.#onSetActive,
      openConfig: RPQueueApp.#onOpenConfig
    }
  };

  static PARTS = {
    content: { template: `modules/${MODULE_ID}/templates/rp-queue.hbs` }
  };

  async _prepareContext(_options) {
    const state = getState();
    const isGM = game.user.isGM;
    const seats = state.roster.map((seat) => ({
      ...seat,
      isMine: seat.userId === game.user.id,
      isCurrent: seat.id === state.round.currentId,
      isRaised: state.round.raised.includes(seat.id),
      isHeld: state.round.held.includes(seat.id),
      isDone: state.round.done.includes(seat.id),
      statusLabel: RPQueueApp.#statusLabel(state, seat.id)
    }));
    const remaining = state.roster.filter(
      (s) => s.id !== state.round.currentId && !state.round.done.includes(s.id) && !state.round.held.includes(s.id)
    ).length;

    return {
      isGM,
      hasRoster: state.roster.length > 0,
      roundActive: state.round.active,
      remaining,
      heldCount: state.round.held.length,
      seats
    };
  }

  static #statusLabel(state, id) {
    if (id === state.round.currentId) return "Speaking now";
    if (state.round.held.includes(id)) return "Holding — will return";
    if (state.round.done.includes(id)) return "Done this round";
    if (state.round.raised.includes(id)) return "Hand raised";
    return "Waiting";
  }

  static #seatId(target) {
    return target.closest("[data-roster-id]")?.dataset.rosterId;
  }

  static async #onRaiseHand(_event, target) {
    await requestAction("raiseHand", { rosterId: RPQueueApp.#seatId(target) });
  }
  static async #onLowerHand(_event, target) {
    await requestAction("lowerHand", { rosterId: RPQueueApp.#seatId(target) });
  }
  static async #onStartRound() {
    await requestAction("startRound");
  }
  static async #onEndRound() {
    await requestAction("endRound");
  }
  static async #onResetRound() {
    if (await foundry.applications.api.DialogV2.confirm({
      window: { title: "Reset RP Queue" },
      content: "<p>Clear the current round (hands, holds, and progress)? The roster itself is kept.</p>"
    })) {
      await requestAction("resetRound");
    }
  }
  static async #onNextTurn() {
    await requestAction("nextTurn");
  }
  static async #onHoldCurrent() {
    await requestAction("holdCurrent");
  }
  static async #onSkipSeat(_event, target) {
    await requestAction("skipSeat", { rosterId: RPQueueApp.#seatId(target) });
  }
  static async #onRecallSeat(_event, target) {
    await requestAction("recallSeat", { rosterId: RPQueueApp.#seatId(target) });
  }
  static async #onSetActive(_event, target) {
    await requestAction("setActive", { rosterId: RPQueueApp.#seatId(target) });
  }
  static async #onOpenConfig() {
    new RosterConfigApp().render(true);
  }
}

/* ------------------------------------------ */
/*  Roster configuration dialog (GM only)      */
/* ------------------------------------------ */

class RosterConfigApp extends foundry.applications.api.HandlebarsApplicationMixin(foundry.applications.api.ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "rp-queue-roster-config",
    tag: "div",
    window: { title: "Configure RP Queue Roster", icon: "fa-solid fa-users" },
    position: { width: 420, height: "auto" },
    actions: {
      addSeat: RosterConfigApp.#onAddSeat,
      removeSeat: RosterConfigApp.#onRemoveSeat,
      moveUp: RosterConfigApp.#onMoveUp,
      moveDown: RosterConfigApp.#onMoveDown
    }
  };

  static PARTS = {
    content: { template: `modules/${MODULE_ID}/templates/roster-config.hbs` }
  };

  async _prepareContext(_options) {
    const state = getState();
    return {
      seats: state.roster,
      users: game.users.filter((u) => !u.isGM).map((u) => ({ id: u.id, name: u.name })),
      actors: game.actors.contents
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((a) => ({ id: a.id, name: a.name }))
    };
  }

  static #seatId(target) {
    return target.closest("[data-roster-id]")?.dataset.rosterId;
  }

  static async #onAddSeat(_event, target) {
    const form = target.closest("form") ?? target.closest(".rpq-config")?.querySelector("form");
    const nameInput = form.querySelector('[name="name"]');
    const userSelect = form.querySelector('[name="userId"]');
    const actorSelect = form.querySelector('[name="actorId"]');
    const name = nameInput.value.trim() || userSelect.options[userSelect.selectedIndex]?.text || "New Seat";
    await requestAction("addSeat", { name, userId: userSelect.value, actorId: actorSelect.value });
    nameInput.value = "";
    this.render();
  }

  static async #onRemoveSeat(_event, target) {
    await requestAction("removeSeat", { rosterId: RosterConfigApp.#seatId(target) });
    this.render();
  }
  static async #onMoveUp(_event, target) {
    await requestAction("moveSeat", { rosterId: RosterConfigApp.#seatId(target), direction: -1 });
    this.render();
  }
  static async #onMoveDown(_event, target) {
    await requestAction("moveSeat", { rosterId: RosterConfigApp.#seatId(target), direction: 1 });
    this.render();
  }
}

/* ------------------------------------------ */
/*  Bootstrap                                  */
/* ------------------------------------------ */

let rpQueueApp = null;

Hooks.once("init", () => {
  game.settings.register(MODULE_ID, "state", {
    scope: "world",
    config: false,
    type: Object,
    default: defaultState(),
    onChange: handleStateChanged
  });

  game.settings.register(MODULE_ID, "announceInChat", {
    name: "Announce turn changes in chat",
    hint: "Post a whispered chat message to the player (and GMs) when it becomes their turn to RP.",
    scope: "world",
    config: true,
    type: Boolean,
    default: true
  });

  game.settings.register(MODULE_ID, "playSound", {
    name: "Play a sound when it's my turn",
    hint: "Client-side: plays a short notification sound just for you when the queue reaches one of your seats.",
    scope: "client",
    config: true,
    type: Boolean,
    default: true
  });

});

Hooks.once("ready", () => {
  registerSocketListener();
  lastKnownCurrentId = getState().round.currentId;

  rpQueueApp = new RPQueueApp();
  rpQueueApp.render(true);

  game.modules.get(MODULE_ID).api = {
    app: rpQueueApp,
    open: () => rpQueueApp.render(true),
    close: () => rpQueueApp.close(),
    toggle: () => (rpQueueApp.rendered ? rpQueueApp.close() : rpQueueApp.render(true))
  };
});

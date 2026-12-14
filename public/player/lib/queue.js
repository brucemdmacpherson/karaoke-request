// Queue and rotation rules. Pure JS, no dependencies.
// Works in the browser (window.KaraokeQueue) and in Node (require).
// This module is the SINGLE owner of the rotation rules: the
// player runs its live queue through createQueue below, and the
// server requires this same module for its local queue (it used
// to keep hand copies of assignRotation / sortQueueByRotation /
// maybeAdvanceRotation, which drifted — the server matched on
// singer name + initials while this module matched name only).
// Singer identity is name + initials (Bruce's rule): the same
// name with different initials is a different singer.
// - A singer who is already in the current rotation goes to the
//   next rotation, so nobody sings twice in one round.
// - Auto-advance: when every non-paused singer in the current
//   rotation has sung (or been removed) and a later rotation is
//   waiting, the show moves to the next rotation. Paused singers
//   do not block it and keep their old rotation number.
// - Placement: bottom | after-current | after-full-round |
//   after-last-added. 'after a full round' always means the next
//   rotation. A singer already in the current rotation cannot
//   join it again.
// - Start Next Rotation moves leftover singers into the next
//   rotation instead of deleting them. Add Rotation splits the
//   last singer of the current rotation into a new next rotation
//   (only when there is no next rotation yet and the current
//   rotation has 2+ singers).
// - Moves stay inside one rotation; crossing the divider is a
//   rotation change.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeQueue = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    function rotOf(item) { return item.rotation || 1; }

    // Canonical singer identity: name + initials, trimmed and
    // case-folded. The server's history, caps-adjacent identity
    // checks and this module all key singers by this string.
    function singerKey(name, initials) {
        return String(name || '').trim().toLowerCase() + '|' +
            String(initials || '').trim().toLowerCase();
    }

    // An item's identity key, whichever shape it carries: the
    // player's items use `singer`, the server's local-queue rows
    // use `name`; both carry `initials` alongside.
    function itemSingerKey(item) {
        if (!item) return singerKey('', '');
        var name = (item.singer !== undefined && item.singer !== null) ? item.singer : item.name;
        return singerKey(name, item.initials);
    }

    // The rotation a new song for this singer lands in: the next
    // rotation when the singer (name + initials) already has a
    // song in the current one, the current rotation otherwise.
    // Pure over a { queue, currentRotation } state, so the server
    // runs its local queue through the exact code the player runs.
    // An unnamed singer has no rotation identity and always
    // lands in the current rotation.
    function assignRotationForState(state, name, initials) {
        if (!state) return 1;
        var current = state.currentRotation || 1;
        if (!String(name || '').trim()) return current;
        var key = singerKey(name, initials);
        var inCurrent = (state.queue || []).some(function (q) {
            return rotOf(q) === current && itemSingerKey(q) === key;
        });
        return inCurrent ? current + 1 : current;
    }

    function sortQueueByRotationForState(state) {
        if (state && Array.isArray(state.queue)) {
            state.queue.sort(function (a, b) { return rotOf(a) - rotOf(b); });
        }
    }

    // Auto-advance: when every non-paused singer in the current
    // rotation has sung and a later rotation is waiting, move to
    // the next rotation. Mutates state.currentRotation; returns
    // true when the rotation advanced.
    function maybeAdvanceRotationForState(state) {
        if (!state || !Array.isArray(state.queue)) return false;
        var current = state.currentRotation || 1;
        var currentLeft = state.queue.some(function (q) {
            return rotOf(q) === current && !q.paused;
        });
        var hasNext = state.queue.some(function (q) {
            return rotOf(q) > current && !q.paused;
        });
        if (!currentLeft && hasNext) {
            state.currentRotation = current + 1;
            return true;
        }
        return false;
    }

    function createQueue(options) {
        var opts = options || {};
        var state = {
            queue: [],
            nowPlaying: null,
            pitch: 0,
            currentRotation: 1,
            placement: opts.placement || 'bottom',
            lastAddedQueueId: null,
            sung: [],
            counter: 1
        };

        function sortQueueByRotation() {
            sortQueueByRotationForState(state);
        }

        function assignRotation(singer, initials) {
            return assignRotationForState(state, singer, initials);
        }

        function maybeAdvanceRotation() {
            return maybeAdvanceRotationForState(state);
        }

        function firstPlayableId() {
            var next = state.queue.find(function (q) { return !q.paused; });
            return next ? next.queueId : null;
        }

        function nextPlayableId(currentId) {
            var idx = currentId
                ? state.queue.findIndex(function (q) { return q.queueId === currentId; })
                : -1;
            for (var i = idx + 1; i < state.queue.length; i++) {
                if (!state.queue[i].paused) return state.queue[i].queueId;
            }
            return null;
        }

        function prevPlayableId(currentId) {
            var idx = currentId
                ? state.queue.findIndex(function (q) { return q.queueId === currentId; })
                : state.queue.length;
            for (var i = idx - 1; i >= 0; i--) {
                if (!state.queue[i].paused) return state.queue[i].queueId;
            }
            return null;
        }

        function endOfBlock(rotation) {
            var q = state.queue;
            var last = -1;
            for (var i = 0; i < q.length; i++) {
                if (rotOf(q[i]) === rotation) last = i;
            }
            if (last >= 0) return last + 1;
            for (var j = 0; j < q.length; j++) {
                if (rotOf(q[j]) > rotation) return j;
            }
            return q.length;
        }

        function computePlacement(singer, initials) {
            var q = state.queue;
            var current = state.currentRotation;
            var placement = state.placement;
            var repeatInCurrent = assignRotation(singer, initials) === current + 1;
            if (placement === 'after-full-round') {
                return { rotation: current + 1, index: endOfBlock(current + 1) };
            }
            var anchorId = null;
            if (placement === 'after-current') anchorId = state.nowPlaying;
            else if (placement === 'after-last-added') anchorId = state.lastAddedQueueId;
            if (anchorId) {
                var idx = q.findIndex(function (item) { return item.queueId === anchorId; });
                if (idx >= 0) {
                    var anchorRot = rotOf(q[idx]);
                    if (repeatInCurrent && anchorRot === current) {
                        return { rotation: current + 1, index: endOfBlock(current + 1) };
                    }
                    return { rotation: anchorRot, index: idx + 1 };
                }
            }
            var rotation = repeatInCurrent ? current + 1 : current;
            return { rotation: rotation, index: endOfBlock(rotation) };
        }

        function nextAfterRemoval(removedIdx) {
            var after = state.queue[removedIdx] || null;
            if (!after) return firstPlayableId();
            return after.paused
                ? (nextPlayableId(after.queueId) || firstPlayableId())
                : after.queueId;
        }

        return {
            state: state,
            sortQueueByRotation: sortQueueByRotation,
            assignRotation: assignRotation,
            maybeAdvanceRotation: maybeAdvanceRotation,
            firstPlayableId: firstPlayableId,
            nextPlayableId: nextPlayableId,
            prevPlayableId: prevPlayableId,
            endOfBlock: endOfBlock,
            computePlacement: computePlacement,

            add: function (track, singer, initials) {
                var cleanSinger = String(singer || '').trim().slice(0, 60);
                var spot = computePlacement(cleanSinger, initials);
                var item = {
                    queueId: 'q' + (state.counter++),
                    trackId: track.id,
                    artist: track.artist,
                    title: track.title,
                    singer: cleanSinger,
                    kind: track.kind,
                    rotation: spot.rotation,
                    paused: false,
                    addedAt: new Date().toISOString()
                };
                // Initials ride the item when the caller has
                // them (the server's direct insert passes the
                // request's initials, so placement above matched
                // on the full name + initials identity). The
                // player's own library add flow has no initials
                // field: the item then carries none, exactly as
                // before — initials are never derived from the
                // name.
                if (initials !== undefined && initials !== null) {
                    item.initials = String(initials).trim();
                }
                state.queue.splice(spot.index, 0, item);
                sortQueueByRotation();
                state.lastAddedQueueId = item.queueId;
                if (!state.nowPlaying) state.nowPlaying = item.queueId;
                return item;
            },

            remove: function (queueId) {
                var idx = state.queue.findIndex(function (q) { return q.queueId === queueId; });
                if (idx < 0) return null;
                var removed = state.queue.splice(idx, 1)[0];
                if (state.lastAddedQueueId === queueId) state.lastAddedQueueId = null;
                if (state.nowPlaying === queueId) {
                    state.nowPlaying = nextAfterRemoval(idx);
                    if (state.nowPlaying) {
                        var np = state.queue.find(function (q) { return q.queueId === state.nowPlaying; });
                        if (np && rotOf(np) > state.currentRotation) maybeAdvanceRotation();
                    }
                }
                return removed;
            },

            setPaused: function (queueId, paused) {
                var entry = state.queue.find(function (q) { return q.queueId === queueId; });
                if (!entry) return null;
                entry.paused = paused === undefined ? !entry.paused : !!paused;
                return entry.paused;
            },

            move: function (queueId, direction) {
                var dir = direction === 'down' ? 1 : (direction === 'up' ? -1 : 0);
                if (!dir) return false;
                var idx = state.queue.findIndex(function (q) { return q.queueId === queueId; });
                if (idx < 0) return false;
                var swap = idx + dir;
                if (swap < 0 || swap >= state.queue.length ||
                    rotOf(state.queue[swap]) !== rotOf(state.queue[idx])) {
                    return false;
                }
                var tmp = state.queue[idx];
                state.queue[idx] = state.queue[swap];
                state.queue[swap] = tmp;
                return true;
            },

            // Drag-and-drop reorder (v3.9.17 queue mirror): move one
            // queue item to a target index. Mirrors the server's
            // /api/queue/:id/move-to: the item adopts the rotation
            // of the neighbour at the landing spot, so dropping it
            // across the divider is a rotation change.
            moveTo: function (queueId, target) {
                var from = state.queue.findIndex(function (q) { return q.queueId === queueId; });
                if (from < 0) return false;
                if (isNaN(target) || target < 0 || target >= state.queue.length) return false;
                if (from === target) return true;
                var moved = state.queue.splice(from, 1)[0];
                state.queue.splice(target, 0, moved);
                var neighbor = state.queue[target + (target > from ? -1 : 1)] ||
                    state.queue[target - 1] || state.queue[target + 1];
                if (neighbor && rotOf(moved) !== rotOf(neighbor)) {
                    moved.rotation = rotOf(neighbor);
                }
                sortQueueByRotation();
                return true;
            },

            // Move the rotation divider (v3.9.17 queue mirror):
            // 'up' pulls the first next-rotation song into the
            // current rotation; 'down' pushes the last current
            // song into the next rotation. Mirrors the server's
            // /api/rotation/move-boundary.
            moveBoundary: function (direction) {
                var current = state.currentRotation;
                if (direction === 'up') {
                    var idx = -1;
                    for (var i = 0; i < state.queue.length; i++) {
                        if (rotOf(state.queue[i]) > current) { idx = i; break; }
                    }
                    if (idx < 0) return false;
                    state.queue[idx].rotation = current;
                } else if (direction === 'down') {
                    var last = -1;
                    for (var j = state.queue.length - 1; j >= 0; j--) {
                        if (rotOf(state.queue[j]) === current) { last = j; break; }
                    }
                    if (last < 0) return false;
                    state.queue[last].rotation = current + 1;
                } else {
                    return false;
                }
                sortQueueByRotation();
                return true;
            },

            // Drag the rotation divider onto a queue position
            // (v3.9.17 queue mirror): songs above the position stay
            // in the current rotation, songs at and below it move
            // to the next rotation. Songs in higher rotations (3+)
            // are untouched. Mirrors /api/rotation/move-boundary-to.
            moveBoundaryTo: function (index) {
                if (isNaN(index) || index < 0 || index > state.queue.length) return false;
                var current = state.currentRotation;
                state.queue.forEach(function (item, i) {
                    var rot = rotOf(item);
                    if (rot !== current && rot !== current + 1) return;
                    item.rotation = i < index ? current : current + 1;
                });
                sortQueueByRotation();
                return true;
            },

            // Set one queue item's rotation (used when a dashboard
            // drag crosses the divider).
            setRotation: function (queueId, rotation) {
                var entry = state.queue.find(function (q) { return q.queueId === queueId; });
                if (!entry) return false;
                var rot = parseInt(rotation, 10);
                if (isNaN(rot) || rot < 1) return false;
                entry.rotation = rot;
                sortQueueByRotation();
                return true;
            },

            clear: function () {
                state.queue = [];
                state.nowPlaying = null;
                state.currentRotation = 1;
                state.lastAddedQueueId = null;
            },

            // Empty tonight's sung list only: the queue, the
            // rotation and what is on stage are untouched. The
            // dashboard's Clear sung list reaches the player
            // as a sung-clear command (the server has already
            // emptied the shared file's copy at command time;
            // this empties the player's own, so its next sync
            // does not write the old entries back).
            clearSung: function () {
                state.sung = [];
            },

            play: function (queueId) {
                var entry = state.queue.find(function (q) { return q.queueId === queueId; });
                if (!entry) return null;
                state.nowPlaying = queueId;
                if (rotOf(entry) > state.currentRotation) {
                    state.currentRotation = rotOf(entry);
                }
                return entry;
            },

            next: function () {
                state.nowPlaying = nextPlayableId(state.nowPlaying);
                return state.nowPlaying;
            },

            prev: function () {
                state.nowPlaying = prevPlayableId(state.nowPlaying);
                return state.nowPlaying;
            },

            // Mark the entry sung: remove it, record it, advance
            // the rotation if the current one is sung out, and
            // pick the next song. Returns { sung, nowPlaying,
            // currentRotation } or null when the id is not queued.
            markSung: function (queueId) {
                var id = queueId || state.nowPlaying || '';
                var idx = state.queue.findIndex(function (q) { return q.queueId === id; });
                if (idx < 0) return null;
                var sung = state.queue.splice(idx, 1)[0];
                sung.sungAt = new Date().toISOString();
                state.sung.unshift(sung);
                if (state.sung.length > 100) state.sung.length = 100;
                if (state.lastAddedQueueId === id) state.lastAddedQueueId = null;
                var advanced = maybeAdvanceRotation();
                var nextId = null;
                if (advanced) {
                    var first = state.queue.find(function (q) {
                        return rotOf(q) === state.currentRotation && !q.paused;
                    });
                    nextId = first ? first.queueId : firstPlayableId();
                } else {
                    nextId = nextAfterRemoval(idx);
                }
                state.nowPlaying = nextId;
                return { sung: sung, nowPlaying: nextId, currentRotation: state.currentRotation };
            },

            rotationNext: function () {
                state.queue.forEach(function (q) {
                    if (rotOf(q) <= state.currentRotation) q.rotation = state.currentRotation + 1;
                });
                state.currentRotation++;
                sortQueueByRotation();
                if (state.nowPlaying) {
                    var np = state.queue.find(function (q) { return q.queueId === state.nowPlaying; });
                    if (!np || np.paused) state.nowPlaying = firstPlayableId();
                }
                return state.currentRotation;
            },

            // Splits the last singer of the current rotation into
            // a new next rotation. Returns false (with a reason)
            // when there is already a next rotation or the current
            // rotation has fewer than 2 singers.
            rotationAdd: function () {
                var current = state.currentRotation;
                var hasNext = state.queue.some(function (q) { return rotOf(q) > current; });
                if (hasNext) return { ok: false, error: 'A next rotation already exists.' };
                var inCurrent = state.queue.filter(function (q) { return rotOf(q) === current; });
                if (inCurrent.length < 2) {
                    return { ok: false, error: 'The current rotation needs at least 2 singers to split.' };
                }
                var last = inCurrent[inCurrent.length - 1];
                last.rotation = current + 1;
                sortQueueByRotation();
                return { ok: true, currentRotation: state.currentRotation };
            },

            // Serialize the live show state (queue, now-playing,
            // rotation, pitch) for sessionStorage, and restore it.
            serialize: function () {
                return {
                    queue: state.queue,
                    nowPlaying: state.nowPlaying,
                    pitch: state.pitch,
                    currentRotation: state.currentRotation,
                    lastAddedQueueId: state.lastAddedQueueId,
                    sung: state.sung,
                    counter: state.counter
                };
            },

            restore: function (data) {
                if (!data || !Array.isArray(data.queue)) return false;
                state.queue = data.queue;
                state.nowPlaying = data.nowPlaying || null;
                state.pitch = typeof data.pitch === 'number' ? data.pitch : 0;
                state.currentRotation = data.currentRotation || 1;
                state.lastAddedQueueId = data.lastAddedQueueId || null;
                state.sung = Array.isArray(data.sung) ? data.sung : [];
                state.counter = data.counter || (state.queue.length + 1);
                sortQueueByRotation();
                return true;
            }
        };
    }

    return {
        createQueue: createQueue,
        // The shared rotation rules in state form, for the
        // server's local queue: the server passes its host state
        // (whose rows carry `name` instead of `singer`) and gets
        // the identical answers the player's queue would give.
        singerKey: singerKey,
        assignRotation: assignRotationForState,
        sortQueueByRotation: sortQueueByRotationForState,
        maybeAdvanceRotation: maybeAdvanceRotationForState
    };
});

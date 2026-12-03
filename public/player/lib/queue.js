// Queue and rotation rules. Pure JS, no dependencies.
// Works in the browser (window.KaraokeQueue) and in Node (require).
// A direct port of the Node player's queue rules (server.js),
// which mirror the singer request system:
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
            state.queue.sort(function (a, b) { return rotOf(a) - rotOf(b); });
        }

        function assignRotation(singer) {
            var name = String(singer || '').trim().toLowerCase();
            if (!name) return state.currentRotation;
            var inCurrent = state.queue.some(function (q) {
                return rotOf(q) === state.currentRotation &&
                    String(q.singer || '').trim().toLowerCase() === name;
            });
            return inCurrent ? state.currentRotation + 1 : state.currentRotation;
        }

        function maybeAdvanceRotation() {
            var current = state.currentRotation;
            var currentLeft = state.queue.some(function (q) {
                return rotOf(q) === current && !q.paused;
            });
            var hasNext = state.queue.some(function (q) {
                return rotOf(q) > current && !q.paused;
            });
            if (!currentLeft && hasNext) {
                state.currentRotation++;
                return true;
            }
            return false;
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

        function computePlacement(singer) {
            var q = state.queue;
            var current = state.currentRotation;
            var placement = state.placement;
            var repeatInCurrent = assignRotation(singer) === current + 1;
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

            add: function (track, singer) {
                var cleanSinger = String(singer || '').trim().slice(0, 60);
                var spot = computePlacement(cleanSinger);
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

            clear: function () {
                state.queue = [];
                state.nowPlaying = null;
                state.currentRotation = 1;
                state.lastAddedQueueId = null;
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

    return { createQueue: createQueue };
});

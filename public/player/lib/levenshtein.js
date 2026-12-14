// Levenshtein edit distance: the one implementation
// (Dec 14, 2026 consolidation, Phase 2). Pure JS, no
// dependencies. Works in the browser (window.KaraokeLevenshtein)
// and in Node (require).
//
// levenshtein(a, b, max): the full distance when max is
// omitted. With a max, a pair whose LENGTHS alone differ by
// more than max short-circuits to max + 1 (the only early
// exit; the DP itself always computes the true distance, so
// a bounded call returns the true distance whenever the
// length check passes). This bounded form is the superset
// the server used for its title-closeness check.
//
// The Creator service carries its own unbounded copy
// (creator-service/lib/creator.js -- a separate service
// cannot load this file); the parity tests pin the two to
// identical distances.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeLevenshtein = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    function levenshtein(a, b, max) {
        var limit = (typeof max === 'number') ? max : Infinity;
        if (Math.abs(a.length - b.length) > limit) return limit + 1;
        var dp = [];
        for (var j = 0; j <= b.length; j++) dp[j] = j;
        for (var i = 1; i <= a.length; i++) {
            var prev = dp[0];
            dp[0] = i;
            for (var k = 1; k <= b.length; k++) {
                var tmp = dp[k];
                dp[k] = Math.min(dp[k] + 1, dp[k - 1] + 1, prev + (a[i - 1] === b[k - 1] ? 0 : 1));
                prev = tmp;
            }
        }
        return dp[b.length];
    }

    return { levenshtein: levenshtein };
});

// Bridge content-script requests to the background service worker.

const iconCache = new Map();
const iconFetchesInFlight = new Set();

async function pageFetchJson(url) {
    const r = await fetch(url, {
        credentials: 'include',
        headers: { Accept: 'application/json' },
        cache: 'no-store'
    });
    if (!r.ok) throw new Error(`HTTP_${r.status}`);
    return JSON.parse(await r.text());
}

async function fetchSubredditIconFromPage(subredditName) {
    if (location.origin !== 'https://www.reddit.com') return null;
    try {
        const data = await pageFetchJson(`${location.origin}/r/${encodeURIComponent(subredditName)}/about.json`);
        const d = data?.data || {};
        let icon = d.community_icon || d.icon_img || null;
        if (icon) icon = icon.split('&amp;').join('&');
        return icon || null;
    } catch (e) {
        return null;
    }
}

function fetchSubredditIcon(subredditName) {
    return new Promise((resolve) => {
        chrome.runtime.sendMessage(
            { type: 'GHOSTDDIT_FETCH_SUBREDDIT_ICON', subreddit: subredditName },
            (resp) => {
                if (chrome.runtime.lastError || !resp || !resp.ok) {
                    // Background request can be blocked (e.g. private-window browsers); try from the page.
                    resolve(fetchSubredditIconFromPage(subredditName));
                    return;
                }
                resolve(resp.icon || null);
            }
        );
    });
}

async function loadIconsForPosts(panel, posts) {
    const uniqueSubs = [
        ...new Set(posts.map((p) => (p.subreddit || '').toLowerCase()).filter(Boolean))
    ].filter((name) => !iconCache.has(name) && !iconFetchesInFlight.has(name));

    if (!uniqueSubs.length) return;

    uniqueSubs.forEach((name) => iconFetchesInFlight.add(name));

    await Promise.all(
        uniqueSubs.map(async (name) => {
            const icon = await fetchSubredditIcon(name);
            iconCache.set(name, icon);
            iconFetchesInFlight.delete(name);
        })
    );

    applyIconsToPanel(panel);
}

async function loadIconsForComments(panel, comments) {
    const uniqueSubs = [
        ...new Set(comments.map((c) => (c.subredditName || '').toLowerCase()).filter(Boolean))
    ].filter((name) => !iconCache.has(name) && !iconFetchesInFlight.has(name));

    if (!uniqueSubs.length) return;

    uniqueSubs.forEach((name) => iconFetchesInFlight.add(name));

    await Promise.all(
        uniqueSubs.map(async (name) => {
            const icon = await fetchSubredditIcon(name);
            iconCache.set(name, icon);
            iconFetchesInFlight.delete(name);
        })
    );

    applyIconsToPanel(panel);
}

// Only allow plain https image URLs; blocks javascript:/data: and attribute break-out.
function sanitizeIconUrl(url) {
    if (typeof url !== 'string') return null;
    try {
        const u = new URL(url);
        return u.protocol === 'https:' ? u.href : null;
    } catch (e) {
        return null;
    }
}

function applyIconsToPanel(panel) {
    if (!panel) return;
    panel.querySelectorAll('.ghostddit-icon-slot').forEach((slot) => {
        const name = (slot.getAttribute('data-subreddit') || '').toLowerCase();
        if (!name || slot.getAttribute('data-icon-applied') === '1') return;
        const icon = iconCache.get(name);
        const safeIcon = sanitizeIconUrl(icon);
        if (safeIcon) {
            const wrapper = document.createElement('span');
            wrapper.className = 'inline-block rounded-full relative h-full w-full';
            const img = document.createElement('img');
            img.src = safeIcon;
            img.alt = '';
            img.className = 'ghostddit-icon-img mb-0 shreddit-subreddit-icon__icon rounded-full overflow-hidden w-full h-full';
            img.width = 24;
            img.style.cssText = 'width:24px;height:24px;object-fit:cover;';
            img.loading = 'lazy';
            img.addEventListener('error', () => img.remove());
            wrapper.appendChild(img);
            slot.replaceChildren(wrapper);
            slot.setAttribute('data-icon-applied', '1');
        }
    });
}
const PAGE_FETCH_FALLBACK_ERRORS = new Set(['BAD_RESPONSE', 'BLOCKED_BY_REDDIT', 'BANNED_OR_PRIVATE', 'HTTP_403']);

function fetchPostsViaBackground(username, sort, timeframe, after) {
    return new Promise((resolve, reject) => {
        chrome.runtime.sendMessage(
            { type: 'GHOSTDDIT_FETCH_POSTS', username, sort, t: timeframe, after },
            (resp) => {
                if (chrome.runtime.lastError) {
                    reject(new Error(chrome.runtime.lastError.message));
                    return;
                }
                if (!resp || !resp.ok) {
                    reject(new Error(resp?.error || 'UNKNOWN_ERROR'));
                    return;
                }
                resolve(resp);
            }
        );
    });
}

async function fetchPostsFromPage(username, sort, timeframe, after) {
    const q = `author:"${username}"`;
    let url = `${location.origin}/search.json?q=${encodeURIComponent(q)}&sort=${encodeURIComponent(sort || 'new')}&limit=25`;
    if (sort === 'top' && timeframe) url += `&t=${encodeURIComponent(timeframe)}`;
    if (after) url += `&after=${encodeURIComponent(after)}`;

    const data = await pageFetchJson(url);
    const posts = (data?.data?.children || [])
        .filter((item) => item.kind === 't3')
        .map((item) => item.data);
    return { ok: true, posts, after: data?.data?.after || null };
}

// Posts come from the same /svc/shreddit/search/ partial comments use; the
// old JSON search endpoints now answer 403 / 429.
function postSearchUrl(username, sort, timeframe) {
    const q = `author:"${username}"`;
    let url = `https://www.reddit.com/svc/shreddit/search/?q=${encodeURIComponent(q)}&type=posts&sort=${encodeURIComponent(sort || 'new')}`;
    if (sort === 'top' && timeframe) url += `&t=${encodeURIComponent(timeframe)}`;
    return url;
}

async function fetchShredditSearchHtml(url) {
    if (location.origin !== 'https://www.reddit.com') return fetchCommentsPageHtml(url);

    const res = await fetch(url, {
        credentials: 'include',
        headers: { Accept: 'text/vnd.reddit.partial+html, text/html;q=0.9' },
        cache: 'no-store'
    });
    if (!res.ok) throw new Error(res.status === 429 ? 'RATE_LIMITED' : `HTTP_${res.status}`);
    return res.text();
}

function rememberSubredditIcon(root, subredditName) {
    const name = (subredditName || '').toLowerCase();
    if (!name || iconCache.has(name)) return;
    const img = root.querySelector('img.shreddit-subreddit-icon__icon, img[src*="communityIcon"]');
    const src = img && img.getAttribute('src');
    if (!src) return;
    const url = src.split('&amp;').join('&');
    if (/^https:\/\//.test(url)) iconCache.set(name, url);
}

// Map a search result onto the Listing fields 08-posts.js reads (no selftext,
// gallery or video in the HTML).
function parsePostCards(doc) {
    const posts = [];
    const seen = new Set();

    doc.querySelectorAll('[data-testid="search-sdui-post"]').forEach((unit) => {
        try {
            let ctx = {};
            try {
                ctx = JSON.parse(unit.getAttribute('data-faceplate-tracking-context') || '{}');
            } catch (e) {}

            const thingId = unit.getAttribute('data-thingid') || (ctx.post && ctx.post.id) || '';
            const id = thingId.replace(/^t3_/, '');
            if (!id || seen.has(thingId)) return;

            const titleLink = unit.querySelector('a[data-testid="post-title"]');
            const href = titleLink && titleLink.getAttribute('href');
            if (!href) return;
            const permalink = href.replace(/^https?:\/\/[^/]+/, '');

            const counterRow = unit.querySelector('[data-testid="search-counter-row"]');
            const numbers = counterRow
                ? Array.from(counterRow.querySelectorAll('faceplate-number'))
                    .map((n) => parseInt(n.getAttribute('number'), 10))
                    .filter((n) => !Number.isNaN(n))
                : [];
            const ts = unit.querySelector('faceplate-timeago')?.getAttribute('ts');
            const thumbEl = unit.querySelector('img[src^="https://"]:not(.shreddit-subreddit-icon__icon):not([src*="communityIcon"]):not([src*="profileIcon"]):not([src*="/avatars/"])');
            const subreddit = (ctx.subreddit && ctx.subreddit.name)
                || (permalink.match(/^\/r\/([^/]+)/) || [])[1] || '';

            seen.add(thingId);
            rememberSubredditIcon(unit, subreddit);
            posts.push({
                id,
                name: thingId.startsWith('t3_') ? thingId : `t3_${id}`,
                title: (ctx.post && ctx.post.title) || (titleLink.textContent || '').trim(),
                subreddit,
                permalink,
                url: `https://www.reddit.com${permalink}`,
                domain: `self.${subreddit}`,
                is_self: true,
                selftext: '',
                over_18: !!(ctx.post && ctx.post.nsfw),
                score: numbers[0] || 0,
                num_comments: numbers[1] || 0,
                created_utc: ts ? Math.floor(new Date(ts).getTime() / 1000) : null,
                thumbnail: thumbEl ? thumbEl.getAttribute('src') : null
            });
        } catch (e) {
        }
    });

    return posts;
}

async function fetchPostsFromShreddit(url) {
    const doc = new DOMParser().parseFromString(await fetchShredditSearchHtml(url), 'text/html');
    return { ok: true, posts: parsePostCards(doc), after: findNextSearchUrl(doc) };
}

async function fetchPostsLegacy(username, sort, timeframe, after) {
    try {
        return await fetchPostsViaBackground(username, sort, timeframe, after);
    } catch (err) {
        // Some setups (e.g. private-window browsers) get the background request
        // blocked by Reddit while the page's own request works. Only possible on
        // www.reddit.com, where the request is same-origin.
        if (location.origin !== 'https://www.reddit.com' || !PAGE_FETCH_FALLBACK_ERRORS.has(err.message)) throw err;
        try {
            return await fetchPostsFromPage(username, sort, timeframe, after);
        } catch (e) {
            throw err;
        }
    }
}

async function fetchPosts(username, sort, timeframe, after) {
    // Shreddit cursors are full URLs; legacy `after` tokens are opaque ids.
    if (typeof after === 'string' && after.startsWith('https://')) return fetchPostsFromShreddit(after);
    if (after) return fetchPostsLegacy(username, sort, timeframe, after);

    let shreddit = null;
    let shredditErr = null;
    try {
        shreddit = await fetchPostsFromShreddit(postSearchUrl(username, sort, timeframe));
        if (shreddit.posts.length) return shreddit;
    } catch (e) {
        shredditErr = e;
    }
    try {
        return await fetchPostsLegacy(username, sort, timeframe, null);
    } catch (legacyErr) {
        if (shreddit) return shreddit;
        throw shredditErr || legacyErr;
    }
}

// Comment search lives on www.reddit.com; from old.reddit.com that's a
// cross-origin request, so the background worker fetches the HTML instead.
function fetchCommentsPageHtml(url) {
    return new Promise((resolve, reject) => {
        chrome.runtime.sendMessage(
            { type: 'GHOSTDDIT_FETCH_COMMENTS_PAGE', url },
            (resp) => {
                if (chrome.runtime.lastError) {
                    reject(new Error(chrome.runtime.lastError.message));
                    return;
                }
                if (!resp || !resp.ok) {
                    reject(new Error(resp?.error || 'UNKNOWN_ERROR'));
                    return;
                }
                resolve(resp.html);
            }
        );
    });
}

function getCookie(name) {
    const escaped = name.replace(/([.$?*|{}()[\]\\/+^])/g, '\\$1');
    const match = document.cookie.match(new RegExp('(?:^|; )' + escaped + '=([^;]*)'));
    return match ? decodeURIComponent(match[1]) : null;
}

async function shredditGraphql(operation, variables) {
    const csrfToken = getCookie('csrf_token');
    if (!csrfToken) throw new Error('NOT_LOGGED_IN');

    const res = await fetch('https://www.reddit.com/svc/shreddit/graphql', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ operation, variables, csrf_token: csrfToken })
    });

    if (!res.ok) throw new Error(`HTTP_${res.status}`);

    const text = await res.text();
    try {
        return text ? JSON.parse(text) : {};
    } catch (e) {
        return {};
    }
}

// Old Reddit's CSRF token ("modhash"). It's in the logout form's hidden
// `uh` input, and also in the r.setup() config script; empty when logged out.
function getModhash() {
    const input = document.querySelector('input[name="uh"]');
    if (input && input.value) return input.value;
    const config = document.getElementById('config');
    const m = config && config.textContent.match(/"modhash":\s*"(\w+)"/);
    return m ? m[1] : null;
}

const OLD_VOTE_DIR = { UP: '1', DOWN: '-1', NONE: '0' };

// Old Reddit has no csrf_token cookie or shreddit GraphQL, so vote through
// its own /api/vote endpoint on the page's origin, with the user's session.
async function oldRedditVote(fullname, voteState) {
    const modhash = getModhash();
    if (!modhash) throw new Error('NOT_LOGGED_IN');

    const res = await fetch(`${location.origin}/api/vote`, {
        method: 'POST',
        credentials: 'include',
        body: new URLSearchParams({ id: fullname, dir: OLD_VOTE_DIR[voteState] || '0', uh: modhash })
    });

    if (!res.ok) throw new Error(`HTTP_${res.status}`);
    return {};
}

function voteOnPost(postId, voteState) {
    if (isOldReddit()) return oldRedditVote(postId, voteState);
    return shredditGraphql('UpdatePostVoteState', { input: { postId, voteState } });
}

function voteOnComment(commentId, voteState) {
    if (isOldReddit()) return oldRedditVote(commentId, voteState);
    return shredditGraphql('UpdateCommentVoteState', { input: { commentId, voteState } });
}

function toFullname(id, kindPrefix) {
    if (!id) return id;
    return id.startsWith(kindPrefix + '_') ? id : `${kindPrefix}_${id}`;
}

function setupVoteControls(cardEl, fullname, kind) {
    const controls = cardEl.querySelector('.ghostddit-vote-controls');
    if (!controls) return;

    const upBtn = controls.querySelector('.ghostddit-vote-up');
    const downBtn = controls.querySelector('.ghostddit-vote-down');
    const scoreEl = controls.querySelector('.ghostddit-vote-score');
    if (!upBtn || !downBtn || !scoreEl) return;

    const baseScore = parseInt(controls.getAttribute('data-base-score'), 10) || 0;
    let state = 'NONE';
    let pending = false;

    function render() {
        const delta = state === 'UP' ? 1 : state === 'DOWN' ? -1 : 0;
        scoreEl.textContent = formatCount(baseScore + delta);
        upBtn.classList.toggle('is-active', state === 'UP');
        downBtn.classList.toggle('is-active', state === 'DOWN');
    }

    async function castVote(nextState) {
        if (pending) return;
        const prevState = state;
        state = prevState === nextState ? 'NONE' : nextState;
        render();

        pending = true;
        upBtn.disabled = true;
        downBtn.disabled = true;

        try {
            if (kind === 'post') {
                await voteOnPost(fullname, state);
            } else {
                await voteOnComment(fullname, state);
            }
        } catch (err) {
            state = prevState;
            render();
        } finally {
            pending = false;
            upBtn.disabled = false;
            downBtn.disabled = false;
        }
    }

    upBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        castVote('UP');
    });
    downBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        castVote('DOWN');
    });
}
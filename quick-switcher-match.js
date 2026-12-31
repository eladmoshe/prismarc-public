// Only compare words from the page title and actual site labels approximately.
// URL paths, query parameters, IDs and address-like input stay literal.
const commonCountrySuffixLabels = new Set(['ac', 'co', 'com', 'edu', 'gov', 'net', 'org']);
const wordChar = /[\p{L}\p{N}]/u;
const wholeWordEdit = 45;

function withoutAccents(text) {
    return text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function fold(text) {
    return withoutAccents(text) || text.toLowerCase();
}

function siteMatch(url, query) {
    if (!['http:', 'https:', 'ftp:'].includes(url.protocol)) return { rank: 0, labels: [] };
    const host = url.hostname.replace(/\.$/, '');
    if (host === query) return { rank: 3, labels: [] };
    if (host.startsWith('[') || /^\d+(?:\.\d+){3}$/.test(host)) return { rank: 0, labels: [] };

    const parts = host.split('.');
    // Skip the top-level domain and common labels such as "co" in "co.il".
    const country = parts.at(-1).length === 2 && commonCountrySuffixLabels.has(parts.at(-2));
    const suffixLength = parts.length > 1 ? 1 + Number(country) : 0;
    const labels = parts.slice(0, parts.length - suffixLength).filter(label => label !== 'www');
    if (query.includes('.')) {
        return { rank: host.endsWith(`.${query}`) && query.split('.').length > suffixLength ? 3 : 0, labels };
    }
    const rank = labels.includes(query) ? 3 : labels.some(label => label.startsWith(query)) ? 2 : 0;
    return { rank, labels };
}

// Chrome can use a formatted address as the title, omitting the scheme,
// www or a final slash. Never turn its path or parameters into title words.
function addressTitle(title, url) {
    if (!/[/?#]/.test(title)) return false;
    const shown = title.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    if (shown !== title && !/\s/.test(title)) return true;
    if (url.protocol === 'file:' && /^file:\/\//i.test(title)) return true;
    // A displayed address may also have decoded spaces in its path.
    const end = shown.search(/[/?#]/);
    if (end <= 0) return false;
    let host = shown.slice(0, end).toLowerCase();
    if (url.hostname.includes('xn--')) {
        // Parse a host only. Prose before an @ could otherwise look like user info.
        if (/[\s@\\]/.test(host)) return false;
        try { host = new URL(`${url.protocol}//${host}`).host; } catch { return false; }
    }
    return host.replace(/^www\./, '') === url.host.replace(/^www\./, '');
}

// A single insertion, omission, substitution or adjacent swap. Stop at the
// first difference and compare the remaining suffix, without a distance matrix.
function editScore(term, word, ranges) {
    if (term.length < 4) return 0;
    let i = 0;
    while (i < term.length && term[i] === word[i]) i++;
    if (i + 1 < term.length && term[i] === word[i + 1] && term[i + 1] === word[i] &&
        term.slice(i + 2) === word.slice(i + 2, term.length)) {
        // Keep a strong transposed prefix while typing, e.g. calned → Calendar.
        if (term.length === word.length || term.length >= 6) {
            ranges?.push([0, term.length]);
            return term.length === word.length ? wholeWordEdit : 41;
        }
    }
    if (!i || term.length < 5 || Math.abs(word.length - term.length) > 1) return 0;
    // Skip one character on the longer side, or both for a substitution.
    const termTail = term.length < word.length ? term.slice(i) : term.slice(i + 1);
    const wordTail = word.length < term.length ? word.slice(i) : word.slice(i + 1);
    if (termTail !== wordTail) return 0;
    // Leave an omitted or substituted letter in the result unmarked.
    if (ranges) {
        if (word.length < term.length) ranges.push([0, word.length]);
        else ranges.push([0, i], [i + 1, word.length]);
    }
    return wholeWordEdit;
}

function abbreviation(term, word, ranges) {
    // Anchor at the start and require at least 60% of the word, e.g. dshbrd.
    if (term.length < 4 || word[0] !== term[0] || word.length * 0.6 > term.length) return false;
    ranges?.push([0, 1]);
    let next = 1;
    for (let i = 1; i < word.length && next < term.length; i++) {
        if (word[i] === term[next]) {
            ranges?.push([i, i + 1]);
            next++;
        }
    }
    return next === term.length;
}

function fuzzyScore(term, words, ranges) {
    let best = 0, winner;
    for (const token of words) {
        const word = token.word;
        if (word.length < term.length - 1 || /[^\p{L}]/u.test(word)) continue;
        const quality = editScore(term, word) ||
            (abbreviation(term, word) ? 40 - (word.length - term.length) : 0);
        if (quality <= best) continue;
        best = quality;
        winner = token;
        if (best === wholeWordEdit) break;
    }
    if (winner && ranges) {
        const letters = [];
        if (!editScore(term, winner.word, letters)) abbreviation(term, winner.word, letters);
        for (const [from, to] of letters) ranges.push([winner.start + from, winner.start + to]);
    }
    return best;
}

function wordStartScore(term, words, ranges) {
    const firstInitial = words.map(({ word }) => word[0]).join('').indexOf(term);
    if (firstInitial >= 0) {
        if (ranges) {
            for (const { start } of words.slice(firstInitial, firstInitial + term.length)) ranges.push([start, start + 1]);
        }
        return 48;
    }
    // One initial and the next word's prefix, as in gcal for Google Calendar.
    if (term.length < 4) return 0;
    const index = words.findIndex(({ word }, i) =>
        word[0] === term[0] && words[i + 1]?.word.startsWith(term.slice(1)));
    if (index < 0) return 0;
    const first = words[index].start, second = words[index + 1].start;
    ranges?.push([first, first + 1], [second, second + term.length - 1]);
    return 42;
}

function titleTokens(raw, folded = fold(raw)) {
    // Splitting before capitals adds spaces and can change contextual case
    // folding (Greek σ/ς). Follow word lengths in the unsplit title.
    function tokens(text) {
        const next = /[\p{L}\p{N}]/gu;
        return (text.match(/[\p{L}\p{N}]+/gu) || []).map(word => {
            const start = next.exec(folded).index;
            next.lastIndex = start + word.length;
            return { word, start };
        });
    }
    const words = tokens(folded);
    // Keep the original word and its components, including HTML + Parser.
    const split = raw.replace(/(?<=\p{Ll})(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/gu, ' ');
    if (split === raw) return { words, parts: words };
    const parts = tokens(fold(split));
    return { words: words.concat(parts), parts };
}

function fuzzyTokens(item, folded, address, labels) {
    const title = item.genericTitle || addressTitle(item.title, address)
        ? { words: [], parts: [] } : titleTokens(item.title, folded);
    // Leading dots pin hits to complete labels and account for skipped www.
    const host = '.' + address.hostname + '.';
    const site = labels.map(word => ({ word, start: host.indexOf('.' + word + '.') }));
    // Hyphenated components are searchable without a whole-site boost.
    // Punycode is an encoding, not a list of words.
    const components = [];
    for (const { word, start } of site) {
        if (!word.includes('-') || word.startsWith('xn--')) continue;
        let offset = start;
        for (const part of word.split('-')) {
            components.push({ word: part, start: offset });
            offset += part.length + 1;
        }
    }
    return { ...title, site, components };
}

function titleQuality(term, { words, parts }, ranges) {
    const initials = ranges && [], letters = ranges && [];
    const prefix = wordStartScore(term, parts, initials);
    const word = fuzzyScore(term, words, letters);
    if (ranges) ranges.push(...(prefix > word ? initials : letters));
    return Math.max(prefix, word);
}

function titleWordCount(title, tokens, term, quality) {
    // Ignore a date or site suffix only when the leading title alone
    // explains the match, e.g. "Google Calendar – Thursday, December 31".
    const end = title.search(/\s[-–—|]\s/);
    if (end > 0) {
        const leading = titleTokens(title.slice(0, end));
        if (titleQuality(term, leading) === quality) return leading.parts.length;
    }
    return tokens.parts.length;
}

function literalScore(title, term, number, ranges) {
    let best = 0, start;
    for (let i = title.indexOf(term); i >= 0; i = title.indexOf(term, i + 1)) {
        if (number && (/\d/.test(title[i - 1]) || /\d/.test(title[i + term.length]))) continue;
        const quality = i && wordChar.test(title[i - 1]) ? 50 :
            i + term.length === title.length || !wordChar.test(title[i + term.length]) ? 100 : 75;
        if (quality > best) {
            best = quality;
            start = i;
            if (best === 100) break;
        }
    }
    if (best) ranges?.push([start, start + term.length]);
    return best;
}

const graphemes = new Intl.Segmenter();

// Match positions refer to folded text. Keep accents and composed characters
// attached to their original letters when translating back to DOM offsets.
function displayRanges(raw, ranges) {
    if (!ranges.length) return [];
    const spans = [];
    if (/[^\x00-\x7F]/.test(raw)) {
        for (const { segment, index } of graphemes.segment(raw)) {
            const length = withoutAccents(segment).length;
            for (let i = 0; i < length; i++) spans.push([index, index + segment.length]);
        }
    }
    const result = [];
    for (const [from, to] of ranges.sort((a, b) => a[0] - b[0])) {
        if (from < 0 || from >= to) continue;
        const start = spans[from]?.[0] ?? from;
        const end = spans[to - 1]?.[1] ?? to;
        const last = result.at(-1);
        if (last && start <= last[1]) last[1] = Math.max(last[1], end);
        else result.push([start, end]);
    }
    return result;
}

export function searchMatcher(query) {
    const text = fold(query.trim());
    const terms = [...new Set(text.split(/\s+/).filter(Boolean))];
    // Bound the work for pastes. Short strings, numbers and punctuation never
    // get edits. Three letters can still stand for three consecutive initials.
    const fuzzyTerms = new Set(terms.filter(term => /^[\p{L}]{3,32}$/u.test(term)));
    const numbers = new Set(terms.length > 1 ? terms.filter(term => /^\d+$/.test(term)) : []);

    // Rendering reuses the same decisions, collecting ranges only for visible
    // rows. A merged or native result can match fields that aren't on screen.
    function score(item, marks, address) {
        if (!text) return { hostname: 0, fuzzy: 0, match: 0 };
        const title = fold(item.title);
        address ??= new URL(item.url);
        // A literal hit in a hidden field must not suppress a visible fuzzy hit.
        const original = !marks && item.originalTitle && fold(item.originalTitle);
        const url = marks ? address.hostname : item.url.toLowerCase();
        const site = siteMatch(address, text);
        let siteQuery = Boolean(site.rank);
        let tokens;
        let matchedWords;
        let fuzzy = 0;
        let match = 0;
        for (const term of terms) {
            // Allow unfinished numbers in page titles. For URLs, avoid matches
            // inside an unrelated long number such as an IP address or port.
            const number = numbers.has(term);
            const inUrl = number || marks ? literalScore(url, term, number, marks?.hostname) : url.includes(term);
            const literal = literalScore(title, term, number && item.genericTitle, marks?.title) ||
                (original && literalScore(original, term, number && item.genericTitle)) || (inUrl ? 30 : 0);
            if (literal) {
                match += literal;
                continue;
            }
            if (!fuzzyTerms.has(term)) {
                if (marks) continue;
                return null;
            }
            tokens ??= fuzzyTokens(item, title, address, site.labels);
            const hostHits = marks && [], titleHits = marks && [], partHits = marks && [];
            const hostScore = fuzzyScore(term, tokens.site, hostHits);
            const titleScore = titleQuality(term, tokens, titleHits);
            const partScore = fuzzyScore(term, tokens.components, partHits);
            const quality = Math.max(hostScore, titleScore, partScore);
            if (marks) {
                if (quality && quality === titleScore) marks.title.push(...titleHits);
                if (quality && quality === hostScore) marks.hostname.push(...hostHits);
                else if (quality && quality === partScore) marks.hostname.push(...partHits);
                continue;
            }
            if (!quality) return null;
            // Whole-label corrections get site priority. Weaker abbreviations
            // only sort history by depth if the site explains the best match.
            if (terms.length === 1) {
                if (hostScore === wholeWordEdit) site.rank = 1;
                siteQuery = Boolean(site.rank) || quality === hostScore;
                if (quality === hostScore) matchedWords = 1;
                else matchedWords = Math.min(
                    quality === titleScore ? titleWordCount(item.title, tokens, term, quality) : Infinity,
                    quality === partScore ? tokens.components.length : Infinity,
                );
            } else if (quality === titleScore) {
                matchedWords = tokens.parts.length;
            }
            fuzzy++;
            match += quality;
        }
        // Break fuzzy ties by how much of the title or site the query covers. The
        // fraction cannot override a stronger match or change literal order.
        if (matchedWords) match += 1 / (1 + matchedWords);
        match += title === text ? 100 : title.startsWith(text) ? 20 : title.includes(text) ? 10 : 0;
        return { hostname: site.rank, siteQuery, fuzzy, match };
    }

    function highlights(item, address = new URL(item.url)) {
        const marks = { title: [], hostname: [] };
        score(item, marks, address);
        return {
            title: displayRanges(item.title, marks.title),
            hostname: displayRanges(address.hostname, marks.hostname),
        };
    }

    function retain(item) {
        if (score(item)) return true;
        // Check each alternate on its own, without the open tab's unread count.
        if (item.alternateTitles?.some(title => score({ title, url: item.url }))) return true;
        // Chrome can tokenize a hyphen as a word break. This provisional
        // check cannot authorize activation or add a new result.
        if ((item.source === 'tab' && !item.bookmarked) || !/[\p{L}\p{N}]-/u.test(text)) return false;
        const phrases = terms.map(term => term.replaceAll('-', ' ').trimEnd());
        return [item.title, ...(item.alternateTitles || [])].some(title => {
            const folded = fold(title);
            return phrases.every(phrase => folded.includes(phrase));
        });
    }

    return { score, retain, highlights, allowRecent: fuzzyTerms.size > 0 };
}

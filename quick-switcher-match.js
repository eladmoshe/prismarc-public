// Only compare words from the page title and actual site labels approximately.
// URL paths, query parameters, IDs and address-like input stay literal.
const commonCountrySuffixLabels = new Set(['ac', 'co', 'com', 'edu', 'gov', 'net', 'org']);
const wordChar = /[\p{L}\p{N}]/u;
const wholeWordEdit = 45;

function fold(text) {
    return text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '') || text.toLowerCase();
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
function editScore(term, word) {
    if (term.length < 4) return 0;
    let i = 0;
    while (i < term.length && term[i] === word[i]) i++;
    if (i + 1 < term.length && term[i] === word[i + 1] && term[i + 1] === word[i] &&
        term.slice(i + 2) === word.slice(i + 2, term.length)) {
        if (term.length === word.length) return wholeWordEdit;
        // Keep a strong transposed prefix while typing, e.g. calned → Calendar.
        if (term.length >= 6) return 41;
    }
    if (!i || term.length < 5 || Math.abs(word.length - term.length) > 1) return 0;
    // Skip one character on the longer side, or both for a substitution.
    const termTail = term.length < word.length ? term.slice(i) : term.slice(i + 1);
    const wordTail = word.length < term.length ? word.slice(i) : word.slice(i + 1);
    return termTail === wordTail ? wholeWordEdit : 0;
}

function abbreviation(term, word) {
    // Anchor at the start and require at least 60% of the word, e.g. dshbrd.
    if (term.length < 4 || word[0] !== term[0] || word.length * 0.6 > term.length) return false;
    let next = 1;
    for (let i = 1; i < word.length && next < term.length; i++) {
        if (word[i] === term[next]) next++;
    }
    return next === term.length;
}

function fuzzyScore(term, words) {
    let best = 0;
    for (const word of words) {
        if (word.length < term.length - 1 || /[^\p{L}]/u.test(word)) continue;
        const edit = editScore(term, word);
        if (edit === wholeWordEdit) return edit;
        best = Math.max(best, edit);
        if (abbreviation(term, word)) best = Math.max(best, 40 - (word.length - term.length));
    }
    return best;
}

function wordStartScore(term, words) {
    if (words.map(word => word[0]).join('').includes(term)) return 48;
    // One initial and the next word's prefix, as in gcal for Google Calendar.
    if (term.length >= 4 && words.some((word, i) =>
        word[0] === term[0] && words[i + 1]?.startsWith(term.slice(1)))) return 42;
    return 0;
}

function titleTokens(raw, folded = fold(raw)) {
    const words = folded.match(/[\p{L}\p{N}]+/gu) || [];
    // Keep the original word and its components, including HTML + Parser.
    const split = raw.replace(/(?<=\p{Ll})(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/gu, ' ');
    if (split === raw) return { words, parts: words };
    const parts = fold(split).match(/[\p{L}\p{N}]+/gu);
    return { words: words.concat(parts), parts };
}

function titleQuality(term, { words, parts }) {
    return Math.max(wordStartScore(term, parts), fuzzyScore(term, words));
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

function literalScore(title, term, number) {
    let best = 0;
    for (let i = title.indexOf(term); i >= 0; i = title.indexOf(term, i + 1)) {
        if (number && (/\d/.test(title[i - 1]) || /\d/.test(title[i + term.length]))) continue;
        if (i && wordChar.test(title[i - 1])) {
            best = Math.max(best, 50);
        } else if (i + term.length === title.length || !wordChar.test(title[i + term.length])) {
            return 100;
        } else {
            best = 75;
        }
    }
    return best;
}

export function searchMatcher(query) {
    const text = fold(query.trim());
    const terms = [...new Set(text.split(/\s+/).filter(Boolean))];
    // Bound the work for pastes. Short strings, numbers and punctuation never
    // get edits. Three letters can still stand for three consecutive initials.
    const fuzzyTerms = new Set(terms.filter(term => /^[\p{L}]{3,32}$/u.test(term)));
    const numbers = new Set(terms.length > 1 ? terms.filter(term => /^\d+$/.test(term)) : []);

    function score(item) {
        if (!text) return { hostname: 0, fuzzy: 0, match: 0 };
        const title = fold(item.title);
        const original = item.originalTitle && fold(item.originalTitle);
        const url = item.url.toLowerCase();
        const address = new URL(item.url);
        const site = siteMatch(address, text);
        let siteQuery = Boolean(site.rank);
        let tokens, siteParts;
        let matchedWords;
        let fuzzy = 0;
        let match = 0;
        for (const term of terms) {
            // Allow unfinished numbers in page titles. For URLs, avoid matches
            // inside an unrelated long number such as an IP address or port.
            const number = numbers.has(term);
            const inUrl = number ? literalScore(url, term, true) : url.includes(term);
            const literal = literalScore(title, term, number && item.genericTitle) ||
                (original && literalScore(original, term, number && item.genericTitle)) || (inUrl ? 30 : 0);
            if (literal) {
                match += literal;
                continue;
            }
            if (!fuzzyTerms.has(term)) return null;
            if (!tokens) {
                tokens = item.genericTitle || addressTitle(item.title, address)
                    ? { words: [], parts: [] } : titleTokens(item.title, title);
                // Hyphenated components are searchable without a whole-site
                // boost. Punycode is an encoding, not a list of words.
                if (address.hostname.includes('-')) {
                    siteParts = site.labels.flatMap(label =>
                        label.includes('-') && !label.startsWith('xn--') ? label.split('-') : []);
                }
            }
            const hostScore = fuzzyScore(term, site.labels);
            const titleScore = titleQuality(term, tokens);
            const partScore = siteParts ? fuzzyScore(term, siteParts) : 0;
            const quality = Math.max(hostScore, titleScore, partScore);
            if (!quality) return null;
            // Whole-label corrections get site priority. Weaker abbreviations
            // only sort history by depth if the site explains the best match.
            if (terms.length === 1) {
                if (hostScore === wholeWordEdit) site.rank = 1;
                siteQuery = Boolean(site.rank) || quality === hostScore;
                if (quality === hostScore) matchedWords = 1;
                else matchedWords = Math.min(
                    quality === titleScore ? titleWordCount(item.title, tokens, term, quality) : Infinity,
                    quality === partScore ? siteParts.length : Infinity,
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

    return { score, retain, allowRecent: fuzzyTerms.size > 0 };
}

// Only compare words from the page title and actual site labels approximately.
// URL paths, query parameters, IDs and address-like input stay literal.
const commonCountrySuffixLabels = new Set(['ac', 'co', 'com', 'edu', 'gov', 'net', 'org']);
const wordChar = /[\p{L}\p{N}]/u;

function fold(text) {
    return text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '') || text.toLowerCase();
}

function siteMatch(href, query) {
    const url = new URL(href);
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

// A single insertion, omission, substitution or adjacent swap. Stop at the
// first difference and compare the remaining suffix, without a distance matrix.
function oneEdit(term, word) {
    if (term.length < 4 || Math.abs(word.length - term.length) > 1) return false;
    let i = 0;
    while (i < term.length && term[i] === word[i]) i++;
    if (term.length === word.length && term[i] === word[i + 1] && term[i + 1] === word[i]) {
        return term.slice(i + 2) === word.slice(i + 2);
    }
    if (!i || term.length < 5) return false;
    if (term.length > word.length) return term.slice(i + 1) === word.slice(i);
    if (term.length < word.length) return term.slice(i) === word.slice(i + 1);
    return term.slice(i + 1) === word.slice(i + 1);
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
        if (oneEdit(term, word)) return 45;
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
        const site = siteMatch(item.url, text);
        let words, parts;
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
            const hostScore = fuzzyScore(term, site.labels);
            if (hostScore && terms.length === 1) site.rank = 1;
            if (!words) {
                words = item.genericTitle ? [] : title.match(/[\p{L}\p{N}]+/gu) || [];
                const split = item.title.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2');
                parts = !item.genericTitle && split !== item.title ? fold(split).match(/[\p{L}\p{N}]+/gu) : words;
                if (parts !== words) words = words.concat(parts);
            }
            const quality = Math.max(hostScore, wordStartScore(term, parts), fuzzyScore(term, words));
            if (!quality) return null;
            fuzzy++;
            match += quality;
        }
        match += title === text ? 100 : title.startsWith(text) ? 20 : title.includes(text) ? 10 : 0;
        return { hostname: site.rank, fuzzy, match };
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

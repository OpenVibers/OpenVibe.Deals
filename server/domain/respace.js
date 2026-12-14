'use strict';
/**
 * Spaces back into imported text that a source's markup ran together ("comfortDropped", "Care100%"): the page, its
 * structured data and its summary all read the same words (12-13, Codex's UI note #754).
 */
function respace(text) {
    // 12-13 (Codex's UI note #754 on the Nike N.A.C. tee): the joins are looked ahead at, not consumed, so a chain of
    // them ("cottonImportedSize") splits at every one; and a whole three-letter word run into a longer capitalised one
    // ("fitEveryday", "FitRelaxed") splits too, while names such as YouTube, PlayStation and WordPress stay whole.
    return String(text || '')
        .replace(/([a-z0-9%)])([.!?])(?=[A-Z][a-z])/g, '$1$2 ')
        .replace(/([a-z]{4,})(?=[A-Z][a-z]{2,})/g, '$1 ')
        .replace(/\b([A-Za-z][a-z]{2})(?=[A-Z][a-z]{4,})/g, '$1 ')
        .replace(/([a-z]{3,})(?=\d)/g, '$1 ');
}

module.exports = { respace };

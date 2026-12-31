'use strict';

const { ApiError } = require('../domain/values');

// One photo in memory, never a Media object or a file on disk. The additional bytes are for the form's text and multipart headers.
const PHOTO_MAX = 2 * 1024 * 1024;
const BODY_MAX = PHOTO_MAX + 32 * 1024;
const TYPE = new Set(['image/jpeg', 'image/png', 'image/webp']);
const tooLarge = () => new ApiError(413, 'request.invalid', 'Choose a photo of 2 MB or less.');
const badPhoto = () => new ApiError(422, 'request.invalid', 'Choose a JPEG, PNG or WebP photo.');

/** Parse the browser's already-bounded multipart body using Node's native form-data reader. */
async function photoForm(body, contentType) {
    const parts = await new Response(body, { headers: { 'Content-Type': contentType } }).formData();
    const fields = {};
    for (const name of ['csrf', 'url', 'image_url']) {
        const values = parts.getAll(name);
        if (values.length > 1 || values.some(v => typeof v !== 'string')) throw new Error('Invalid form field');
        if (values.length) fields[name] = values[0];
    }
    const files = parts.getAll('image_file');
    if (files.length > 1 || files.some(v => typeof v === 'string' && v !== '')) throw new Error('Choose one photo');
    // A browser's unselected file field is an empty File without a name; Node may decode it as an empty string.
    // An explicitly selected empty file is invalid.
    const photo = files[0];
    return { fields, photo: photo && (photo.name || photo.size) ? photo : null };
}

/** Accept a small ordinary image, retaining only its data URL for the existing private read. */
async function photoDataUrl(photo) {
    if (!photo) return null;
    if (photo.size > PHOTO_MAX) throw tooLarge();
    if (!photo.size || !TYPE.has(photo.type)) throw badPhoto();
    const bytes = Buffer.from(await photo.arrayBuffer());
    const valid = photo.type === 'image/jpeg' ? bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
        : photo.type === 'image/png' ? bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
            : bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
    if (!valid) throw badPhoto();
    return `data:${photo.type};base64,${bytes.toString('base64')}`;
}

module.exports = { BODY_MAX, PHOTO_MAX, photoForm, photoDataUrl };

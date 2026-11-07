// Mimics a download-manager extension: listens but makes no suggestion.
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => { suggest(); });

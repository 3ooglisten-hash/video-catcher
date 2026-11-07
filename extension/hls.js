// HLS save entry point. Playlist selection, key-cache checks, transfer and
// diagnostics are separate modules under hls/.
import {startHlsPage} from './hls/hls-page.mjs';

startHlsPage(location.hash.slice(1));

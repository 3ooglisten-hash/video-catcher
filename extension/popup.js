// Popup entry point. The list, state model and diagnostic view live in popup/.
import {startPopup} from './popup/controller.mjs';
import {setupRecentSaves} from './popup/recent-saves.mjs';

startPopup();
setupRecentSaves();

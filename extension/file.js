// File save entry point. Job loading, source selection, privacy and transfer
// live in file/ so each concern can be changed independently.
import {startFilePage} from './file/file-page.mjs';

startFilePage(location.hash.slice(1));

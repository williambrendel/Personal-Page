import "./chat-input-form.js?v=6d7c4c89";
import "./starter-chips.js?v=660930b4";
import "./quick-links.js?v=5a889ae6";
import "./more.js?v=89cf334d";
import "./file-drop.js?v=4f9c4b2d";

// ?viewport prints what the viewport units actually resolve to on the
// device in hand. Nothing loads it otherwise. See scripts/viewport-probe.js.
// Date.now() rather than a stamped version: the probe is the thing you
// reach for when you do not trust what the page is doing, and a cached
// copy of it answering an older question is the last thing you want.
if (location.search.includes("viewport")) import(`./viewport-probe.js?t=${Date.now()}`);

requestAnimationFrame(() => document.body.removeAttribute("loading"));

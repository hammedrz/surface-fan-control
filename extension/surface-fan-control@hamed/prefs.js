import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {SettingsUi} from './settingsUi.js';

export default class SurfaceFanControlPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        window.set_default_size(720, 900);
        window._surfaceFanUi = new SettingsUi(window);
    }
}

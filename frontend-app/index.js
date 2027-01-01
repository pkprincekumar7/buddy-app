/**
 * @format
 */

// First: expo's fetch (installed in place of React Native's since expo 58.1) builds every
// request and response on ReadableStream, which Hermes doesn't have and nothing else here
// installs. Without it every API call fails with "Property 'ReadableStream' doesn't exist".
// It only adds the stream globals that are missing.
import 'web-streams-polyfill/polyfill';
// Amplify Auth (src/api/session.ts) makes the PKCE verifier and the OAuth state with
// crypto.getRandomValues, which Hermes doesn't have: installed before Amplify loads.
import 'react-native-get-random-values';
import './global.css';
import { AppRegistry, LogBox } from 'react-native';
import Config from 'react-native-config';
import App from './App';
import { name as appName } from './app.json';
import { installIosGradientFix } from './src/theme/iosGradientFix';

// iOS blends see-through gradient stops differently from the web and Android (gold-to-navy
// cards came out brown): add premultiplied stops before anything renders.
installIosGradientFix();

// The Maestro test build (.env.e2e): the debug build's warning banners can cover a button a
// flow taps, and the stand-in's answers make some on purpose (a 401 before signing in).
if (Config.E2E === '1') {
  LogBox.ignoreAllLogs();
}

AppRegistry.registerComponent(appName, () => App);

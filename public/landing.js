// The public landing page is served at "/" to visitors who are not signed in.
// The installed apps (home-screen app, Android/iPhone app, Windows/Mac app) open "/" too:
// send them straight to the login screen instead of the landing page.
(function () {
  var standalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
  var nativeApp = !!window.Capacitor || /Electron\//.test(navigator.userAgent);
  if (standalone || nativeApp) location.replace('/login');
})();

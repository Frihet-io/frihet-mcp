// Fixed `error` text of the 403 the OAuth callback returns when the Firebase identity has no
// verified email. Single source for the Worker (it emits it) and for the first-connection
// classifier (it recognizes it): never hand-copy this string.
export const OAUTH_CALLBACK_VERIFIED_EMAIL_REQUIRED = "A verified email address is required";

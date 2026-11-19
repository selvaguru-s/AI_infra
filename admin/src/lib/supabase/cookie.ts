/** The operator session lives in its own cookie. Cookies are shared between ports on one host, so without this a customer sign-in on :3000 would also sign in here (and the reverse). */
export const SESSION_COOKIE = "sb-admin";
export const cookieOptions = { name: SESSION_COOKIE };

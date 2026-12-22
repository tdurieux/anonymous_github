// Templates every visitor needs. Layers add their own when they load.
import { render as page404 } from "../partials/404.htm";
import { render as artMirror } from "../partials/art/mirror.htm";
import { render as artMissing } from "../partials/art/missing.htm";
import { render as artSignin } from "../partials/art/signin.htm";
import { render as footer } from "../partials/footer.htm";
import { render as header } from "../partials/header.htm";
import { render as home } from "../partials/home.htm";
import { render as reviewConsent } from "../partials/reviewConsent.htm";
import { render as signin } from "../partials/signin.htm";

export const templates = {
  "partials/404.htm": page404,
  "partials/art/mirror.htm": artMirror,
  "partials/art/missing.htm": artMissing,
  "partials/art/signin.htm": artSignin,
  "partials/footer.htm": footer,
  "partials/header.htm": header,
  "partials/home.htm": home,
  "partials/reviewConsent.htm": reviewConsent,
  "partials/signin.htm": signin,
};

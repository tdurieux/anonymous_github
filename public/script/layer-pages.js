import { registerLayer } from "./layers.js";
import * as controllers from "./pages.js";
import { components, codeEditor } from "./components.js";
import Tree from "./tree.js";
import { dataTablesDirective } from "./table-enhance.js";
import { paperScrollspy } from "./scrollspy.js";
import { render as anonymize } from "../partials/anonymize.htm";
import { render as claim } from "../partials/claim.htm";
import { render as conference } from "../partials/conference.htm";
import { render as conferences } from "../partials/conferences.htm";
import { render as connections } from "../partials/connections.htm";
import { render as dashboard } from "../partials/dashboard.htm";
import { render as explorer } from "../partials/explorer.htm";
import { render as gist } from "../partials/gist.htm";
import { render as newConference } from "../partials/newConference.htm";
import { render as pageView } from "../partials/pageView.htm";
import { render as profile } from "../partials/profile.htm";
import { render as pullRequest } from "../partials/pullRequest.htm";
import { render as status } from "../partials/status.htm";

registerLayer("pages", {
  controllers,
  components: { ...components, Tree },
  directives: { "code-editor": codeEditor, "data-tables": dataTablesDirective, "paper-scrollspy": paperScrollspy },
  templates: {
    "partials/anonymize.htm": anonymize,
    "partials/claim.htm": claim,
    "partials/conference.htm": conference,
    "partials/conferences.htm": conferences,
    "partials/connections.htm": connections,
    "partials/dashboard.htm": dashboard,
    "partials/explorer.htm": explorer,
    "partials/gist.htm": gist,
    "partials/newConference.htm": newConference,
    "partials/pageView.htm": pageView,
    "partials/profile.htm": profile,
    "partials/pullRequest.htm": pullRequest,
    "partials/status.htm": status,
  },
});

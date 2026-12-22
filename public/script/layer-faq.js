import { registerLayer } from "./layers.js";
import { paperScrollspy } from "./scrollspy.js";
import { render as faq } from "../partials/faq.htm";

registerLayer("faq", { templates: { "partials/faq.htm": faq }, directives: { "paper-scrollspy": paperScrollspy } });

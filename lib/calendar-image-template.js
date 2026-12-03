// Provisioning of the image interpreter Prompt Library template, shared by the
// first-use fallback (lib/calendar-attachment-image.js) and the manual script
// (scripts/ensure-calendar-image-interpreter-template.js). No "@/" imports, so
// plain Node can load it.

import {
  CALENDAR_IMAGE_INTERPRETER_TEMPLATE_SLUG,
  CALENDAR_IMAGE_INTERPRETER_TEMPLATE_NAME,
  CALENDAR_IMAGE_INTERPRETER_TEMPLATE_TEXT,
} from "./default-prompt-templates.js";

export const CALENDAR_IMAGE_INTERPRETER_TEMPLATE_ID = "tpl-calendar-reference-image-interpreter";

const findBySlug = (client) => client.promptTemplate.findUnique({
  where: { slug: CALENDAR_IMAGE_INTERPRETER_TEMPLATE_SLUG },
  select: { id: true },
});

/** Creates the template when missing. Never updates. Returns "exists" | "created". */
export async function ensureImageInterpreterTemplateRow(client) {
  if (await findBySlug(client)) return "exists";
  try {
    await client.promptTemplate.create({
      data: {
        id: CALENDAR_IMAGE_INTERPRETER_TEMPLATE_ID,
        name: CALENDAR_IMAGE_INTERPRETER_TEMPLATE_NAME,
        slug: CALENDAR_IMAGE_INTERPRETER_TEMPLATE_SLUG,
        category: "calendar",
        outputType: "json",
        templateText: CALENDAR_IMAGE_INTERPRETER_TEMPLATE_TEXT,
        defaultTemplateText: CALENDAR_IMAGE_INTERPRETER_TEMPLATE_TEXT,
      },
    });
    return "created";
  } catch (err) {
    // A concurrent request created it first; anything else is a real failure.
    if (err?.code === "P2002" && (await findBySlug(client))) return "exists";
    throw err;
  }
}

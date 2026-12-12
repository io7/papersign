---
name: PaperSign
description: A restrained document workspace for reusable visual signatures.
colors:
  green: '#163f38'
  green-hover: '#22584d'
  focus: '#337e66'
  focus-on-dark: '#cfe6d6'
  ink: '#243b32'
  muted: '#586a60'
  canvas: '#f4f6f3'
  paper: '#fff'
  soft: '#edf3ed'
  line: '#dce3dc'
  field-line: '#7a8e80'
  button-line: '#c7d3c9'
  specimen: '#fafcf8'
  document-workspace: '#e7ece5'
  nav-text: '#d1dfd6'
  nav-hover: '#235247'
  nav-active: '#346053'
  red: '#a12f31'
  red-hover: '#852226'
  control-surface: '#edf1eb'
  control-text: '#536659'
  status-text: '#4c6251'
  pending-surface: '#f9efce'
  pending-text: '#73581b'
  signed-surface: '#e5f2e6'
  signed-text: '#30653b'
  revoked-surface: '#f3e7e5'
  revoked-text: '#8c4942'
  icon-hover: '#e7eee7'
  drawing-line: '#bbcabe'
  baseline: '#c4d0c3'
  drawing-placeholder: '#66796a'
  signature-black: '#182c3d'
  signature-blue: '#2555a4'
typography:
  display:
    fontFamily: DM Sans Variable, sans-serif
    fontSize: 54px
    fontWeight: 620
    lineHeight: 1.14
    letterSpacing: -0.04em
  headline:
    fontFamily: DM Sans Variable, sans-serif
    fontSize: 34px
    fontWeight: 620
    lineHeight: 1.2
    letterSpacing: -0.035em
  title:
    fontFamily: DM Sans Variable, sans-serif
    fontSize: 21px
    fontWeight: 620
    lineHeight: 1.35
    letterSpacing: -0.02em
  body:
    fontFamily: DM Sans Variable, sans-serif
    fontSize: 15px
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: normal
  label:
    fontFamily: DM Sans Variable, sans-serif
    fontSize: 13px
    fontWeight: 570
    lineHeight: 1.5
    letterSpacing: normal
  button:
    fontFamily: DM Sans Variable, sans-serif
    fontSize: 14px
    fontWeight: 570
    lineHeight: 1.5
    letterSpacing: normal
  metadata:
    fontFamily: DM Sans Variable, sans-serif
    fontSize: 12px
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: normal
  status:
    fontFamily: DM Sans Variable, sans-serif
    fontSize: 11px
    fontWeight: 400
    lineHeight: 1.4
    letterSpacing: normal
rounded:
  handle: 3px
  badge: 5px
  field: 7px
  control: 8px
  workspace: 10px
  panel: 12px
  empty: 14px
  circle: 50%
spacing:
  '4': 4px
  '7': 7px
  '8': 8px
  '10': 10px
  '12': 12px
  '14': 14px
  '16': 16px
  '18': 18px
  '20': 20px
  '22': 22px
  '24': 24px
  '25': 25px
  '28': 28px
  '32': 32px
  '36': 36px
  '40': 40px
  '44': 44px
  '48': 48px
components:
  button-primary:
    backgroundColor: '{colors.green}'
    textColor: '{colors.paper}'
    typography: '{typography.button}'
    rounded: '{rounded.control}'
    padding: 10px 16px
  button-primary-hover:
    backgroundColor: '{colors.green-hover}'
  button-secondary:
    backgroundColor: '{colors.paper}'
    textColor: '{colors.green}'
    typography: '{typography.button}'
    rounded: '{rounded.control}'
    padding: 10px 16px
  button-secondary-hover:
    backgroundColor: '{colors.soft}'
  button-danger:
    backgroundColor: '{colors.red}'
    textColor: '{colors.paper}'
    typography: '{typography.button}'
    rounded: '{rounded.control}'
    padding: 10px 16px
  button-danger-hover:
    backgroundColor: '{colors.red-hover}'
  button-icon:
    backgroundColor: transparent
    rounded: '{rounded.field}'
    padding: 8px
  button-icon-hover:
    backgroundColor: '{colors.icon-hover}'
  button-text:
    backgroundColor: transparent
    textColor: '{colors.green}'
    typography: '{typography.label}'
    padding: 5px 0
  input:
    backgroundColor: '{colors.paper}'
    textColor: '{colors.ink}'
    typography: '{typography.body}'
    rounded: '{rounded.field}'
    padding: 10px 12px
  navigation-link:
    textColor: '{colors.nav-text}'
    rounded: '{rounded.control}'
    padding: 12px 14px
  navigation-link-hover:
    backgroundColor: '{colors.nav-hover}'
  navigation-link-active:
    backgroundColor: '{colors.nav-active}'
    textColor: '{colors.paper}'
  status:
    backgroundColor: '{colors.control-surface}'
    textColor: '{colors.status-text}'
    typography: '{typography.status}'
    rounded: '{rounded.badge}'
    padding: 4px 8px
  status-pending:
    backgroundColor: '{colors.pending-surface}'
    textColor: '{colors.pending-text}'
  status-signed:
    backgroundColor: '{colors.signed-surface}'
    textColor: '{colors.signed-text}'
  status-revoked:
    backgroundColor: '{colors.revoked-surface}'
    textColor: '{colors.revoked-text}'
  panel:
    backgroundColor: '{colors.paper}'
    textColor: '{colors.ink}'
    rounded: '{rounded.panel}'
    padding: 25px
  signature-card:
    backgroundColor: '{colors.paper}'
    rounded: '{rounded.panel}'
  signature-preview:
    backgroundColor: '{colors.specimen}'
    height: 180px
    padding: 35px 25px
  signature-input:
    backgroundColor: '{colors.paper}'
    rounded: '{rounded.control}'
    height: 202px
  segmented:
    backgroundColor: '{colors.control-surface}'
    rounded: '{rounded.control}'
    padding: 4px
  segmented-selected:
    backgroundColor: '{colors.paper}'
    textColor: '{colors.green}'
    rounded: '{rounded.badge}'
    padding: 8px 10px
---

# Design System: PaperSign

<!-- impeccable:design-map -->
Name: PaperSign
Colors: primary: green #163f38; neutral: ink #243b32; semantic: red #a12f31; content: signature-black #182c3d; primary: green-hover #22584d; primary: focus #337e66; primary: nav-hover #235247 (+26 more in the sidecar)
Fonts: DM Sans Variable (display, headline, title, body, label, button, metadata, status)
Spacing: 4 4px, 7 7px, 8 8px, 10 10px, 12 12px, 14 14px, 16 16px, 18 18px, 20 20px, 22 22px, 24 24px, 25 25px, 28 28px, 32 32px, 36 36px, 40 40px, 44 44px, 48 48px
Radius: handle 3px, badge 5px, field 7px, control 8px, workspace 10px, panel 12px, empty 14px, circle 50%
North Star: "Restrained correspondence stationery"
Rules:
- The Paper First Rule. Give actual documents white paper and a quiet green-gray surround; let the user's signature supply the expressive mark.
- The One Face Rule. Use the bundled DM Sans family for interface copy; keep handwritten expression inside actual signature content.
- The Paper Depth Rule. Reserve the existing soft shadow for PDF paper; keep ordinary controls, library cards, and inspector panels flat.
Elevation:
- PDF paper: 0 4px 14px #23432a1a
Don't:
- Don't turn signature blue into a competing interface accent.
- Don't spread the PDF paper shadow to ordinary cards and controls.
- Don't replace real signature specimens with decorative mock handwriting or invented customer documents.
- Don't hide the current account identity on mobile.
- Don't treat the canvas-only PDF preview as an accessible text document.
- Don't promote constrained 8px or 10px annotations into reusable body or instruction styles.
Do:
- Do retain the deep green shell, white document paper, and quiet green-gray work areas.
- Do show actual signature artwork with containment and preserve the complete stroke shape.
- Do use the bundled DM Sans hierarchy and visible written status labels.
- Do keep keyboard focus, the signed-in identity, and the PDF review link visible through responsive changes.
- Do keep recipient consent and the final signing action explicit.
- Do use genuine empty states before the account has signatures or documents.
Map: web/style.css
Map: web/main.ts
Map: .impeccable/surfaces/workspace.md
Map: PRODUCT.md
Map: web/components/CopyField.vue
Full: .impeccable/design-full.md (read a section when you need its detail)

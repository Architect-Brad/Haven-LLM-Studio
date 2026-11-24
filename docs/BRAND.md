# Brand Theme — Platinum Mist

Haven LLM Studio's brand theme is **Platinum Mist**: a light, high-contrast
palette built from two core colors.

## Core palette

| Token | Hex | Use |
|---|---|---|
| **Platinum Mist** | `#D9DEE5` | Primary surfaces, app/website background |
| **Orbit Black** | `#0E1117` | Primary text, headings, accent/CTA fills |

## Derived tokens

| Token | Hex | Use |
|---|---|---|
| Surface raised | `#E7ECF2` | Cards, panels, navigation surfaces |
| Surface sunken | `#CED6E1` | Tertiary surfaces, inputs |
| Border | `#AFBAC8` | Dividers and outlines |
| Text secondary | `#465269` | Supporting copy |
| Text muted | `#6B778B` | Captions, metadata |
| Accent hover | `#374756` | Hover state of accent fills |
| Accent secondary | `#5A6B82` | Secondary accent / gradients |
| Success | `#1B7A4B` | Positive state |
| Warning | `#9A6B12` | Caution state |
| Error | `#B3261E` | Error state |

## Where it is applied

- Desktop React UI — `src/app/ui/styles.css` (CSS custom properties)
- Standalone desktop UI — `src/app/index.html` and Electron window background in `src/app/main.ts`
- Mobile app — `mobile/App.tsx` and `mobile/src/screens/*.tsx`
- Website — the `:root` tokens in every `website/*.html` page
- Generated social image — `website/generate-icons.sh`

Glass overlays use `rgba(14, 17, 23, …)` tints so they read as subtle shadows
on Platinum Mist surfaces. Keep white text (`#fff`) only on Orbit Black fills
for contrast.

// One 14×12 drawing of site/assets/sprawl.svg, packed into 2×4 Braille cells
// or 1×2 half blocks. Keep the spaces for alignment and use regular weight
// so fallback Braille fonts leave the gaps between the rails clear.
export const SPRAWL_MARK = {
  compact: ['⢀⡴⢋⡭⠭⠭⠉', '⠻⣄⣉⣉⣉⠙⣦', '⣀⣒⣒⣚⣡⠞⠁'],
  large: [
    '   ▄█▀▀▀▀▀▀▀▀▀',
    ' ▄█▀ ▄█▀▀▀▀▀  ',
    '██  ▀▀▀▀▀▀▀█▄ ',
    ' ▀█▄▄▄▄▄▄▄  ██',
    '  ▄▄▄▄▄█▀ ▄█▀ ',
    '▄▄▄▄▄▄▄▄▄█▀   ',
  ],
} as const

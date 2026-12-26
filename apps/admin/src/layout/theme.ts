import type { ThemeConfig } from 'antd';

// The colours and sizes of the admin app, all in this place: white and light greys, and one violet for what can be
// clicked or is chosen.
const WHITE = '#fdfdfe';
const PAGE = '#f4f4f6';
const LINE = '#e4e1e8';
const INK = '#1d1a2b';
const GREY_TEXT = '#5d5b68';
/** The violet of the palette is #8072fa. White text on that is hard to read, so this one is a little darker. */
const VIOLET = '#6554e0';
const VIOLET_TINT = '#efedfe';

export const FRAME_LINE = `1px solid ${LINE}`;
export const AVATAR = { background: VIOLET_TINT, color: VIOLET };

export const theme: ThemeConfig = {
  token: {
    colorPrimary: VIOLET,
    colorPrimaryHover: '#8072fa',
    colorInfo: VIOLET,
    colorLink: VIOLET,
    colorLinkHover: '#8072fa',
    colorText: INK,
    colorTextHeading: INK,
    colorTextSecondary: GREY_TEXT,
    colorBorder: '#dbd7de',
    colorBorderSecondary: LINE,
    borderRadius: 8,
  },
  components: {
    Button: { primaryShadow: 'none', colorPrimaryHover: '#5645cf' },
    Layout: { siderBg: WHITE, headerBg: WHITE, bodyBg: PAGE, headerHeight: 56, headerPadding: '0 20px' },
    Menu: {
      itemHeight: 38,
      itemBg: WHITE,
      subMenuItemBg: WHITE,
      itemColor: GREY_TEXT,
      itemHoverColor: INK,
      itemHoverBg: '#f3f2f6',
      itemSelectedBg: VIOLET_TINT,
      itemSelectedColor: VIOLET,
      subMenuItemSelectedColor: INK,
      activeBarBorderWidth: 0,
    },
    Table: {
      cellPaddingBlock: 12,
      headerBg: '#f1eff5',
      headerColor: GREY_TEXT,
      headerSplitColor: 'transparent',
      rowHoverBg: '#f9f8fd',
      borderColor: LINE,
    },
  },
};

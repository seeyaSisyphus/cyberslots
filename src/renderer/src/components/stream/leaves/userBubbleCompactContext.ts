import { createContext } from 'react';

/** 窄泳道（如 2/3 选手赛马）默认折叠多行/长指令气泡为单行摘要，释放首屏阅读高度。 */
export const UserBubbleCompactContext = createContext(false);

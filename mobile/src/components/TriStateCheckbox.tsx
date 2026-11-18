import { memo } from 'react';

import {
  TriStateCheckbox as SharedTriStateCheckbox,
  type TriStateCheckboxProps,
} from '@shared-ui/components/TriStateCheckbox';

export type { TriStateCheckboxProps, TriStateCheckboxState } from '@shared-ui/components/TriStateCheckbox';

export const TriStateCheckbox = memo(function TriStateCheckbox(
  props: TriStateCheckboxProps,
): JSX.Element {
  return (
    <SharedTriStateCheckbox
      element="div"
      iconSize={12}
      sizeClassName="h-5 w-5 cursor-pointer transition-all duration-200 active:scale-90"
      uncheckedClassName="border-[1.5px] border-line/90 bg-transparent hover:border-accent"
      {...props}
    />
  );
});

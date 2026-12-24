// The business date of the schedule: back, forward, today, or typed.
import { useState } from 'react';
import { Button, Input, Space } from 'antd';
import { LeftOutlined, RightOutlined } from '@ant-design/icons';
import { addDays, isDay } from './dates';

export function DateBar(p: {
  day: string;
  today: string;
  /** days one step moves: 1 in the day view, 7 in the week view */
  step: number;
  onChange: (day: string) => void;
}) {
  // What is typed stays on screen: a year passes through 0002, 0020, 0202 and is no date to load yet.
  const [typed, setTyped] = useState({ text: p.day, day: p.day });
  if (typed.day !== p.day) setTyped({ text: p.day, day: p.day });
  const unit = p.step === 1 ? 'day' : 'week';
  return (
    <Space.Compact>
      <Button
        icon={<LeftOutlined />}
        aria-label={`Previous ${unit}`}
        onClick={() => p.onChange(addDays(p.day, -p.step))}
      />
      <Input
        type="date"
        aria-label="Business date"
        style={{ width: 160 }}
        value={typed.text}
        onChange={(e) => {
          const text = e.target.value;
          const day = isDay(text) ? text : p.day;
          setTyped({ text, day });
          if (day !== p.day) p.onChange(day);
        }}
      />
      <Button
        icon={<RightOutlined />}
        aria-label={`Next ${unit}`}
        onClick={() => p.onChange(addDays(p.day, p.step))}
      />
      <Button disabled={p.day === p.today} onClick={() => p.onChange(p.today)}>
        Today
      </Button>
    </Space.Compact>
  );
}

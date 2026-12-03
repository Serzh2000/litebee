# Утилиты LiteBee Wing

Экспериментальные скрипты для проверки протокола и исходные упаковщики шагов LiteBee Go.
Запускайте из корня репозитория через `python -m`, чтобы работали импорты соседних модулей.

```powershell
python -m tools.legacy.drone_probe --help
```

Та же команда с `--help` работает для `drone_calib`, `drone_color`, `drone_hop`,
`drone_hop_xy`, `drone_move` и `drone_where`. Без `--help` утилиты могут
подключаться к дрону и посылать команды.

`python -X utf8 -m tools.legacy.step_packers` запускает локальный самотест
упаковщиков и выводит примеры байтовых пакетов.
